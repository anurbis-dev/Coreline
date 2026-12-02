// Coreline Deck (ADR-0047): the tray app on the workstation. The shell stays thin: a tray icon, one window,
// start with the system, one instance, and the agent (apps/agent, a Node single executable) as its child.

// No console window next to Deck on Windows in release builds.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod agent;
mod i18n;
mod smoke;

use std::sync::Mutex;

use i18n::t;
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager, RunEvent, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::{MacosLauncher, ManagerExt};

/// The running agent, stopped when Deck quits.
struct AgentSlot(Mutex<Option<agent::Agent>>);

/// Argument the system start passes, so Deck starts in the tray without opening its window.
const HIDDEN_ARG: &str = "--hidden";

/// Called by the window's script once the page ran.
#[tauri::command]
fn deck_ready() {
    smoke::mark_page_ready();
}

fn show_window(app: &AppHandle) {
    if let Some(window) = app.get_webview_window("main") {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}

fn create_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", t("tray.open"), true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", t("tray.quit"), true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &quit])?;
    let mut tray = TrayIconBuilder::with_id("main").tooltip(t("app.title")).menu(&menu).on_menu_event(|app, event| match event.id().as_ref() {
        "open" => show_window(app),
        // RunEvent::Exit stops the agent.
        "quit" => app.exit(0),
        _ => {}
    });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    tray.build(app)?;
    Ok(())
}

fn create_window(app: &AppHandle, visible: bool) -> tauri::Result<tauri::WebviewWindow> {
    let window = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title(t("app.title"))
        .inner_size(420.0, 560.0)
        .min_inner_size(320.0, 360.0)
        .visible(visible)
        .build()?;
    // Closing the window keeps Deck in the tray; Quit in the tray menu exits.
    let handle = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = handle.hide();
        }
    });
    Ok(window)
}

/// Start with the system is on by default (ADR-0047). It is switched on once, so a person who turns it off in the
/// system settings keeps it off; the switch in the window comes later.
fn autostart_default(app: &AppHandle) {
    if cfg!(debug_assertions) {
        return;
    }
    let Ok(dir) = app.path().app_config_dir() else { return };
    let marker = dir.join("autostart-default-applied");
    if marker.exists() {
        return;
    }
    match app.autolaunch().enable() {
        Ok(()) => {
            let _ = std::fs::create_dir_all(&dir);
            let _ = std::fs::write(&marker, b"");
        }
        Err(e) => eprintln!("coreline deck: could not turn on start with the system: {e}"),
    }
}

fn stop_agent(app: &AppHandle) {
    if let Some(state) = app.try_state::<AgentSlot>() {
        if let Some(agent) = state.0.lock().ok().and_then(|mut slot| slot.take()) {
            let _ = agent.stop();
        }
    }
}

/// Starts the agent in child mode with the signed-in user's key. Without a key Deck stays signed out (sign-in in
/// the window comes later).
fn start_agent(app: &AppHandle) {
    let Ok(home) = app.path().home_dir() else { return };
    let config = agent::config_path(&home);
    let Some(api_key) = agent::key_from_config(&config) else {
        eprintln!("coreline deck: no API key in {}; signed out", config.display());
        return;
    };
    let log = app.path().app_log_dir().map(|d| d.join("agent.log")).ok();
    match agent::Agent::spawn(&agent::Options { config: None, log, api_key }) {
        Ok(agent) => {
            if let Ok(mut slot) = app.state::<AgentSlot>().0.lock() {
                *slot = Some(agent);
            }
        }
        Err(e) => eprintln!("coreline deck: the agent did not start: {e}"),
    }
}

fn main() {
    let smoke = smoke::requested();
    let hidden = std::env::args().any(|a| a == HIDDEN_ARG);

    let mut builder = tauri::Builder::default();
    // A second start shows the running Deck's window. The smoke check runs alone and must not hand over to it.
    if smoke.is_none() {
        builder = builder.plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| show_window(app)));
    }
    let app = builder
        .plugin(tauri_plugin_autostart::init(MacosLauncher::LaunchAgent, Some(vec![HIDDEN_ARG])))
        .manage(AgentSlot(Mutex::new(None)))
        .invoke_handler(tauri::generate_handler![deck_ready])
        .setup(move |app| {
            let handle = app.handle().clone();
            if let Some(result) = smoke.clone() {
                let tray = create_tray(&handle).map_err(|e| e.to_string());
                let window = create_window(&handle, true).map_err(|e| e.to_string()).and_then(|w| match w.is_visible() {
                    Ok(true) => Ok(()),
                    Ok(false) => Err("the window is not visible".to_string()),
                    Err(e) => Err(e.to_string()),
                });
                smoke::run(result, tray, window);
                return Ok(());
            }
            create_tray(&handle)?;
            create_window(&handle, !hidden)?;
            autostart_default(&handle);
            start_agent(&handle);
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("Coreline Deck failed to start");

    app.run(|handle, event| {
        if let RunEvent::Exit = event {
            stop_agent(handle);
        }
    });
}
