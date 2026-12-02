// The agent (apps/agent) as Deck's child process (ADR-0047). It ships next to Deck's own executable as a Tauri
// externalBin, built by `npm run build:sea -w @coreline/agent`, and lives as long as Deck does.

use std::fs::File;
use std::io::{self, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

pub struct Options {
    /// A config file other than the agent's default (~/.coreline/agent.json).
    pub config: Option<PathBuf>,
    /// Where the agent's output goes; none discards it.
    pub log: Option<PathBuf>,
}

pub struct Agent {
    child: Child,
}

/// The agent executable next to Deck's: Tauri installs an externalBin there without its target suffix.
pub fn executable() -> io::Result<PathBuf> {
    let exe = std::env::current_exe()?;
    let dir = exe.parent().ok_or_else(|| io::Error::other("Deck's executable has no folder"))?;
    Ok(dir.join(format!("coreline-agent{}", std::env::consts::EXE_SUFFIX)))
}

fn output(log: &Option<PathBuf>) -> io::Result<(Stdio, Stdio)> {
    let Some(path) = log else { return Ok((Stdio::null(), Stdio::null())) };
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let file = File::create(path)?;
    Ok((file.try_clone()?.into(), file.into()))
}

impl Agent {
    pub fn spawn(options: &Options) -> io::Result<Agent> {
        let exe = executable()?;
        if !exe.exists() {
            return Err(io::Error::new(io::ErrorKind::NotFound, format!("{} is missing", exe.display())));
        }
        let (stdout, stderr) = output(&options.log)?;
        let mut command = Command::new(&exe);
        // stdin stays open while Deck runs; the agent may treat its end as Deck being gone.
        command.stdin(Stdio::piped()).stdout(stdout).stderr(stderr);
        if let Some(config) = &options.config {
            command.env("CORELINE_AGENT_CONFIG", config);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            command.creation_flags(CREATE_NO_WINDOW);
        }
        Ok(Agent { child: command.spawn()? })
    }

    pub fn id(&self) -> u32 {
        self.child.id()
    }

    /// Whether the process has exited, with its status.
    pub fn exited(&mut self) -> Option<String> {
        match self.child.try_wait() {
            Ok(Some(status)) => Some(status.to_string()),
            Ok(None) => None,
            Err(e) => Some(e.to_string()),
        }
    }

    /// Closes the agent's stdin, gives it a moment to stop on its own, then kills it.
    pub fn stop(mut self) {
        drop(self.child.stdin.take());
        let until = Instant::now() + Duration::from_secs(2);
        while Instant::now() < until {
            if let Ok(Some(_)) = self.child.try_wait() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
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
