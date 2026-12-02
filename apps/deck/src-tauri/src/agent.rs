// The agent (apps/agent) as Deck's child process (ADR-0047). It ships next to Deck's own executable as a Tauri
// externalBin, built by `npm run build:sea -w @coreline/agent`, and runs in child mode (apps/agent/README.md,
// "Child mode"): the API key goes over stdin, never in argv or the environment; stdin stays open for the agent's
// lifetime, so the agent stops on its own when Deck quits, crashes or is killed; stdout carries JSON events.

use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::time::{Duration, Instant};

use serde_json::{json, Value};

pub struct Options {
    /// A config file other than the agent's default (~/.coreline/agent.json).
    pub config: Option<PathBuf>,
    /// Where the agent's stderr goes; none discards it.
    pub log: Option<PathBuf>,
    pub api_key: String,
}

pub struct Agent {
    child: Child,
    events: Receiver<Value>,
}

/// The agent executable next to Deck's: Tauri installs an externalBin there without its target suffix.
pub fn executable() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().ok_or_else(|| io::Error::other("Deck's executable has no folder"))?;
    Ok(dir.join(format!("coreline-agent{}", std::env::consts::EXE_SUFFIX)))
}

/// The agent's config file, found as the agent finds it.
pub fn config_path(home: &Path) -> PathBuf {
    ["CORELINE_AGENT_CONFIG", "CUETRACK_AGENT_CONFIG"]
        .iter()
        .find_map(|name| std::env::var_os(name).filter(|v| !v.is_empty()).map(PathBuf::from))
        .unwrap_or_else(|| home.join(".coreline").join("agent.json"))
}

/// The API key the Electron window keeps in agent.json. Until Deck keeps it in the OS credential store (ADR-0047),
/// Deck takes it from there and hands it over; the agent itself ignores it in child mode.
pub fn key_from_config(path: &Path) -> Option<String> {
    let text = std::fs::read_to_string(path).ok()?;
    let config: Value = serde_json::from_str(&text).ok()?;
    config.get("apiKey")?.as_str().filter(|k| !k.is_empty()).map(str::to_string)
}

fn log_file(log: &Option<PathBuf>) -> io::Result<Stdio> {
    let Some(path) = log else { return Ok(Stdio::null()) };
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    Ok(File::create(path)?.into())
}

impl Agent {
    pub fn spawn(options: &Options) -> io::Result<Agent> {
        let exe = executable()?;
        if !exe.exists() {
            return Err(io::Error::new(io::ErrorKind::NotFound, format!("{} is missing", exe.display())));
        }
        let mut command = Command::new(&exe);
        command.arg("--child").stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(log_file(&options.log)?);
        if let Some(config) = &options.config {
            command.env("CORELINE_AGENT_CONFIG", config);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        let mut child = command.spawn()?;

        let (send, events) = mpsc::channel();
        if let Some(stdout) = child.stdout.take() {
            std::thread::spawn(move || {
                for line in BufReader::new(stdout).lines() {
                    let Ok(line) = line else { break };
                    match serde_json::from_str::<Value>(&line) {
                        Ok(event) if event.get("event").is_some() => {
                            if event["event"] != "ready" {
                                eprintln!("coreline deck: agent event: {event}");
                            }
                            if send.send(event).is_err() {
                                break;
                            }
                        }
                        _ => eprintln!("coreline deck: unexpected agent output: {line}"),
                    }
                }
            });
        }

        let handshake = format!("{}\n", json!({ "apiKey": options.api_key }));
        let written = match child.stdin.as_mut() {
            Some(stdin) => stdin.write_all(handshake.as_bytes()).and_then(|_| stdin.flush()),
            None => Err(io::Error::other("the agent has no stdin")),
        };
        let agent = Agent { child, events };
        if let Err(e) = written {
            agent.stop();
            return Err(e);
        }
        Ok(agent)
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// The next event from the agent's stdout, waiting up to `timeout`.
    pub fn next_event(&self, timeout: Duration) -> Option<Value> {
        self.events.recv_timeout(timeout).ok()
    }

    /// Whether the process has exited, with its status.
    pub fn exited(&mut self) -> Option<String> {
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.to_string()),
            Ok(None) => None,
            Err(e) => Some(e.to_string()),
        }
    }

    /// Closes the agent's stdin and waits for it to stop on its own; kills it only if it is still running 5 s
    /// later. Returns the exit code, or None when it had to be killed (or was killed by a signal).
    pub fn stop(mut self) -> Option<i32> {
        drop(self.child.stdin.take());
        let until = Instant::now() + Duration::from_secs(5);
        while Instant::now() < until {
            if let Ok(Some(status)) = self.child.try_wait() {
                return status.code();
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
        None
    }
}

/// `GET /status` on the agent's localhost API with its local token: the body of a 200 answer.
pub fn status(port: u16, token: &str) -> Result<String, String> {
    let address = SocketAddr::from(([127, 0, 0, 1], port));
    let mut stream = TcpStream::connect_timeout(&address, Duration::from_secs(2)).map_err(|e| e.to_string())?;
    stream.set_read_timeout(Some(Duration::from_secs(3))).map_err(|e| e.to_string())?;
    let request = format!("GET /status HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nX-Coreline-Agent-Token: {token}\r\nConnection: close\r\n\r\n");
    stream.write_all(request.as_bytes()).map_err(|e| e.to_string())?;
    let mut answer = String::new();
    stream.read_to_string(&mut answer).map_err(|e| e.to_string())?;
    let (head, body) = answer.split_once("\r\n\r\n").ok_or("no HTTP answer")?;
    let line = head.lines().next().unwrap_or_default();
    if line.split_whitespace().nth(1) != Some("200") {
        return Err(line.to_string());
    }
    // The JSON object, whether or not the body came chunked.
    match (body.find('{'), body.rfind('}')) {
        (Some(start), Some(end)) if end > start => Ok(body[start..=end].to_string()),
        _ => Err("the answer has no JSON body".to_string()),
    }
}
