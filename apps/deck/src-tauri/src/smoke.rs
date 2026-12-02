// `coreline-deck --smoke <result.json>`: starts Deck as usual (tray, window, agent) with a throwaway agent config,
// checks every step, writes the result as JSON and exits 0, or 1 with the failing step named. CI runs it headless
// on each operating system (ADR-0047, .github/workflows/deck.yml).
//
// The agent runs in child mode with a server that cannot be reached and a dummy key handed over on stdin: it starts
// its localhost API offline, and `GET /status` with the local token answers without any network. Last, Deck closes
// the agent's stdin, as quitting or being killed does, and the agent must exit with 0 by itself.

use std::net::TcpListener;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

use crate::agent::{self, Agent};

static PAGE_READY: AtomicBool = AtomicBool::new(false);

const STEP_TIMEOUT: Duration = Duration::from_secs(45);
/// How long the processes sit idle before their memory is read.
const IDLE: Duration = Duration::from_secs(5);

pub fn mark_page_ready() {
    PAGE_READY.store(true, Ordering::SeqCst);
}

/// The result path when Deck was started with `--smoke <path>`.
pub fn requested() -> Option<PathBuf> {
    let mut args = std::env::args().skip(1);
    while let Some(arg) = args.next() {
        if arg == "--smoke" {
            return Some(args.next().map(PathBuf::from).unwrap_or_else(|| PathBuf::from("deck-smoke.json")));
        }
    }
    None
}

struct Report {
    path: PathBuf,
    started: Instant,
    steps: Vec<Value>,
    extra: serde_json::Map<String, Value>,
}

impl Report {
    fn step(&mut self, name: &str, outcome: Result<Value, String>) -> bool {
        let ms = self.started.elapsed().as_millis() as u64;
        let ok = outcome.is_ok();
        let entry = match outcome {
            Ok(detail) => json!({ "name": name, "ok": true, "atMs": ms, "detail": detail }),
            Err(error) => json!({ "name": name, "ok": false, "atMs": ms, "error": error }),
        };
        eprintln!("coreline deck smoke: {entry}");
        self.steps.push(entry);
        ok
    }

    /// Writes the result and exits the process: 0 when every step passed.
    fn finish(self, agent: Option<Agent>) -> ! {
        if let Some(agent) = agent {
            let _ = agent.stop();
        }
        let failed = self.steps.iter().find(|s| s["ok"] == false).and_then(|s| s["name"].as_str()).map(str::to_string);
        let mut result = json!({
            "ok": failed.is_none(),
            "failedStep": failed,
            "os": std::env::consts::OS,
            "arch": std::env::consts::ARCH,
            "deckVersion": env!("CARGO_PKG_VERSION"),
            "steps": self.steps,
        });
        if let Some(map) = result.as_object_mut() {
            map.extend(self.extra);
        }
        let text = serde_json::to_string_pretty(&result).unwrap_or_default();
        if let Err(e) = std::fs::write(&self.path, &text) {
            eprintln!("coreline deck smoke: cannot write {}: {e}", self.path.display());
        }
        println!("{text}");
        std::process::exit(if failed.is_none() { 0 } else { 1 });
    }
}

fn free_port() -> Result<u16, String> {
    let listener = TcpListener::bind(("127.0.0.1", 0)).map_err(|e| e.to_string())?;
    Ok(listener.local_addr().map_err(|e| e.to_string())?.port())
}

fn throwaway_config(dir: &Path, port: u16, token: &str) -> Result<PathBuf, String> {
    std::fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    let path = dir.join("agent.json");
    // Port 9 (discard) is closed on loopback, so the server is unreachable at once.
    let config = json!({ "server": "http://127.0.0.1:9", "port": port, "views": [], "localToken": token });
    std::fs::write(&path, config.to_string()).map_err(|e| e.to_string())?;
    Ok(path)
}

fn log_tail(path: &Path) -> String {
    let text = std::fs::read_to_string(path).unwrap_or_default();
    let start = text.len().saturating_sub(2000);
    let start = (start..text.len()).find(|&i| text.is_char_boundary(i)).unwrap_or(text.len());
    text[start..].trim().to_string()
}

/// Called from Deck's setup with the outcome of the tray and the window; the rest runs on its own thread.
pub fn run(path: PathBuf, tray: Result<(), String>, window: Result<(), String>) {
    let mut report = Report { path, started: Instant::now(), steps: Vec::new(), extra: serde_json::Map::new() };
    let tray_ok = report.step("tray", tray.map(|_| json!(null)));
    let window_ok = report.step("window", window.map(|_| json!(null)));
    std::thread::spawn(move || {
        if !tray_ok || !window_ok {
            report.finish(None);
        }

        let until = Instant::now() + STEP_TIMEOUT;
        while !PAGE_READY.load(Ordering::SeqCst) && Instant::now() < until {
            std::thread::sleep(Duration::from_millis(50));
        }
        let page = if PAGE_READY.load(Ordering::SeqCst) { Ok(json!(null)) } else { Err("the window's page did not run its script".to_string()) };
        if !report.step("page", page) {
            report.finish(None);
        }

        let stamp = SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_nanos()).unwrap_or_default();
        let dir = std::env::temp_dir().join(format!("coreline-deck-smoke-{}-{stamp}", std::process::id()));
        let token = format!("smoke-{stamp:x}");
        let log = dir.join("agent.log");
        let spawned = free_port().and_then(|port| {
            let config = throwaway_config(&dir, port, &token)?;
            let options = agent::Options { config: Some(config), log: Some(log.clone()), api_key: "ctk_smoke".to_string() };
            Agent::spawn(&options).map_err(|e| e.to_string())
        });
        let mut agent = match spawned {
            Ok(agent) => agent,
            Err(e) => {
                let exe = agent::executable().map(|p| p.display().to_string()).unwrap_or_default();
                report.step("agent_spawn", Err(format!("{e} ({exe})")));
                report.finish(None);
            }
        };
        report.step("agent_spawn", Ok(json!({ "pid": agent.id() })));

        // Child mode: the agent reports `ready` with its port once the localhost API listens.
        let until = Instant::now() + STEP_TIMEOUT;
        let ready = loop {
            if let Some(event) = agent.next_event(Duration::from_millis(200)) {
                match event["event"].as_str() {
                    Some("ready") => match event["port"].as_u64().and_then(|p| u16::try_from(p).ok()) {
                        Some(port) => break Ok((port, event)),
                        None => break Err(format!("ready without a port: {event}")),
                    },
                    Some("error") | Some("unauthorized") => break Err(format!("{event}; agent log: {}", log_tail(&log))),
                    _ => {}
                }
            }
            if let Some(status) = agent.exited() {
                break Err(format!("the agent exited ({status}): {}", log_tail(&log)));
            }
            if Instant::now() >= until {
                break Err(format!("no ready event; agent log: {}", log_tail(&log)));
            }
        };
        let port = match ready {
            Ok((port, event)) => {
                report.step("agent_ready", Ok(event));
                port
            }
            Err(e) => {
                report.step("agent_ready", Err(e));
                report.finish(Some(agent));
            }
        };

        let until = Instant::now() + STEP_TIMEOUT;
        let mut last = String::from("no answer yet");
        let answer = loop {
            if let Some(status) = agent.exited() {
                break Err(format!("the agent exited ({status}): {}", log_tail(&log)));
            }
            match agent::status(port, &token) {
                Ok(body) => match serde_json::from_str::<Value>(&body) {
                    Ok(value) if value.get("version").is_some() => break Ok(value),
                    _ => last = format!("unexpected status answer: {body}"),
                },
                Err(e) => last = e,
            }
            if Instant::now() >= until {
                break Err(format!("{last}; agent log: {}", log_tail(&log)));
            }
            std::thread::sleep(Duration::from_millis(200));
        };
        if !report.step("agent_answer", answer) {
            report.finish(Some(agent));
        }

        std::thread::sleep(IDLE);
        if let Some(memory) = memory(agent.id()) {
            report.extra.insert("idleMemoryPssKb".to_string(), memory);
        }
        // Closing stdin is what Deck quitting, crashing or being killed does to the agent: it must exit by itself.
        let stopped = match agent.stop() {
            Some(0) => Ok(json!({ "exitCode": 0 })),
            Some(code) => Err(format!("the agent exited with {code} after stdin closed")),
            None => Err("the agent did not exit within 5 s of stdin closing and was killed".to_string()),
        };
        report.step("agent_stop", stopped);
        let _ = std::fs::remove_dir_all(&dir);
        report.finish(None);
    });
}

/// Memory after the idle wait, Linux only: Deck with all its descendants (WebKit runs its pages in child processes),
/// and the agent alone. Proportional set size (PSS): shared library pages are split between the processes that map
/// them, so the sum over the tree does not count GTK and WebKit once per process as resident sizes would.
#[cfg(target_os = "linux")]
fn memory(agent_pid: u32) -> Option<Value> {
    use std::collections::HashMap;
    fn pss_kb(pid: u32) -> u64 {
        let rollup = std::fs::read_to_string(format!("/proc/{pid}/smaps_rollup")).unwrap_or_default();
        rollup.lines().find_map(|l| l.strip_prefix("Pss:")).and_then(|v| v.split_whitespace().next()?.parse().ok()).unwrap_or(0)
    }
    let mut parents: HashMap<u32, u32> = HashMap::new();
    for entry in std::fs::read_dir("/proc").ok()?.flatten() {
        let Some(pid) = entry.file_name().to_str().and_then(|s| s.parse::<u32>().ok()) else { continue };
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap_or_default();
        // The parent follows the command name, which is in parentheses and may contain spaces.
        if let Some(ppid) = stat.rsplit_once(") ").and_then(|(_, rest)| rest.split_whitespace().nth(1)?.parse().ok()) {
            parents.insert(pid, ppid);
        }
    }
    let me = std::process::id();
    let in_tree = |mut pid: u32| loop {
        if pid == me {
            return true;
        }
        match parents.get(&pid) {
            Some(&parent) if parent != 0 && parent != pid => pid = parent,
            _ => return false,
        }
    };
    let total: u64 = parents.keys().filter(|&&pid| in_tree(pid)).map(|&pid| pss_kb(pid)).sum();
    let agent = pss_kb(agent_pid);
    Some(json!({ "deckWithChildren": total, "agent": agent, "deckWithoutAgent": total.saturating_sub(agent) }))
}

#[cfg(not(target_os = "linux"))]
fn memory(_agent_pid: u32) -> Option<Value> {
    None
}
