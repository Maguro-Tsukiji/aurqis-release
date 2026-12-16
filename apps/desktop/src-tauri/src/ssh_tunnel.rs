//! Reaches a remote AURQIS through the user's own `ssh` client, for machines
//! that are only reachable over SSH.
//!
//! `ssh -W` forwards one connection over its standard input and output, so no
//! local port stays open and the tunnel ends with the connection. Keys, host
//! names and jump hosts come from the user's SSH config. AURQIS never asks for
//! an SSH password and never accepts an unknown host key.

use crate::peer_protocol::DEFAULT_PEER_PORT;
use std::net::Ipv4Addr;
use std::path::PathBuf;
use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::process::Command;

/// `ssh://[user@]host[:ssh port][/AURQIS port]`. The host may be an alias from the SSH config.
#[derive(Debug, Clone, PartialEq)]
pub struct SshTarget {
    user: Option<String>,
    host: String,
    ssh_port: Option<u16>,
    peer_port: u16,
}

impl SshTarget {
    pub fn parse(raw: &str) -> Result<Self, String> {
        let invalid = || "SSH の接続先は ssh://ユーザー名@ホスト名 の形式で入力してください".to_string();
        let rest = raw.trim().strip_prefix("ssh://").ok_or_else(invalid)?;
        let rest = rest.split('?').next().unwrap_or("");
        let (authority, path) = rest.split_once('/').unwrap_or((rest, ""));
        let (user, host_port) = match authority.rsplit_once('@') {
            Some((user, host)) => (Some(user), host),
            None => (None, authority),
        };
        let (host, ssh_port) = match host_port.split_once(':') {
            Some((host, port)) => (host, Some(port.parse().ok().filter(|p| *p > 0).ok_or_else(invalid)?)),
            None => (host_port, None),
        };
        // A leading '-' would be read by ssh as an option.
        let name = |s: &str| {
            !s.is_empty() && !s.starts_with('-') && s.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
        };
        if !name(host) || !user.is_none_or(name) {
            return Err(invalid());
        }
        let peer_port = match path.trim_matches('/') {
            "" => DEFAULT_PEER_PORT,
            port => port.parse().ok().filter(|p| *p > 0).ok_or_else(invalid)?,
        };
        Ok(Self { user: user.map(str::to_string), host: host.to_string(), ssh_port, peer_port })
    }

    pub fn url(&self) -> String {
        let user = self.user.as_ref().map(|u| format!("{u}@")).unwrap_or_default();
        let port = self.ssh_port.map(|p| format!(":{p}")).unwrap_or_default();
        format!("ssh://{user}{}{port}/{}", self.host, self.peer_port)
    }

    fn args(&self) -> Vec<String> {
        let mut args: Vec<String> = [
            "-T", "-o", "BatchMode=yes", "-o", "ConnectTimeout=15", "-o", "ServerAliveInterval=15", "-o", "ClearAllForwardings=yes",
        ].map(String::from).into();
        if let Some(port) = self.ssh_port {
            args.extend(["-p".into(), port.to_string()]);
        }
        if let Some(user) = &self.user {
            args.extend(["-l".into(), user.clone()]);
        }
        args.extend(["-W".into(), format!("127.0.0.1:{}", self.peer_port), self.host.clone()]);
        args
    }
}

fn resolve_ssh() -> Option<PathBuf> {
    #[cfg(windows)]
    let extra = std::env::var_os("SystemRoot").map(|r| PathBuf::from(r).join(r"System32\OpenSSH\ssh.exe")).into_iter().collect();
    #[cfg(not(windows))]
    let extra = vec![PathBuf::from("/usr/bin/ssh")];
    crate::github::resolve_cli("ssh", extra)
}

/// What ssh printed, to explain a connection that did not come up.
#[derive(Clone, Default)]
pub struct SshLog(Arc<Mutex<String>>);

impl SshLog {
    /// The reason for a failure, and whether trying again without a change could help.
    pub async fn failure(&self) -> Option<(String, bool)> {
        // The message can arrive just after the stream closes.
        for _ in 0..10 {
            if let Some(found) = explain(&self.0.lock().unwrap()) {
                return Some(found);
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
        }
        None
    }
}

fn explain(log: &str) -> Option<(String, bool)> {
    let last = log.lines().map(str::trim).rfind(|l| !l.is_empty())?;
    let last: String = last.chars().take(300).collect();
    Some(if log.contains("Permission denied") {
        (format!("SSH にサインインできませんでした。パスワードなしで接続できるよう、SSH 鍵を設定してください（{last}）"), false)
    } else if log.contains("Host key verification failed") {
        ("SSH のホスト鍵を確認できませんでした。先にターミナルから ssh で一度接続し、ホスト鍵を確認してください".into(), false)
    } else if log.contains("open failed") || log.contains("administratively prohibited") {
        (format!("SSH では接続できましたが、接続先で AURQIS の共有が動いていません（{last}）"), true)
    } else {
        (format!("SSH: {last}"), true)
    })
}

/// A stream whose other end is the remote AURQIS. Dropping it ends ssh.
pub async fn open(target: &SshTarget) -> Result<(TcpStream, SshLog), String> {
    let ssh = resolve_ssh().ok_or("ssh コマンドが見つかりません。OpenSSH クライアントをインストールしてください")?;
    open_with(&ssh, target.args()).await
}

async fn open_with(ssh: &std::path::Path, args: Vec<String>) -> Result<(TcpStream, SshLog), String> {
    // The WebSocket code works on TCP streams, so ssh's pipes are bridged to a private pair.
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await.map_err(|e| e.to_string())?;
    let near = TcpStream::connect(listener.local_addr().map_err(|e| e.to_string())?).await.map_err(|e| e.to_string())?;
    let own = near.local_addr().map_err(|e| e.to_string())?;
    let far = loop {
        let (stream, from) = listener.accept().await.map_err(|e| e.to_string())?;
        // Another local program could have connected first.
        if from == own {
            break stream;
        }
    };
    drop(listener);

    let mut command = Command::new(ssh);
    command.args(args).stdin(Stdio::piped()).stdout(Stdio::piped()).stderr(Stdio::piped()).kill_on_drop(true);
    #[cfg(windows)]
    command.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    let mut child = command.spawn().map_err(|e| format!("ssh を起動できませんでした: {e}"))?;
    let (mut stdin, mut stdout, mut stderr) = (child.stdin.take().unwrap(), child.stdout.take().unwrap(), child.stderr.take().unwrap());

    let log = SshLog::default();
    let sink = log.clone();
    tokio::spawn(async move {
        let mut buf = [0u8; 1024];
        while let Ok(n @ 1..) = stderr.read(&mut buf).await {
            let mut text = sink.0.lock().unwrap();
            if text.len() < 16 * 1024 {
                text.push_str(&String::from_utf8_lossy(&buf[..n]));
            }
        }
    });
    tokio::spawn(async move {
        let (mut from_app, mut to_app) = far.into_split();
        tokio::select! {
            _ = async { let _ = tokio::io::copy(&mut from_app, &mut stdin).await; } => {}
            _ = async { let _ = tokio::io::copy(&mut stdout, &mut to_app).await; let _ = to_app.shutdown().await; } => {}
        }
        let _ = child.kill().await;
    });
    Ok((near, log))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_and_normalizes_targets() {
        let target = SshTarget::parse(" ssh://me@build.example.com:2222/19000?code=123456 ").unwrap();
        assert_eq!(target.url(), "ssh://me@build.example.com:2222/19000");
        assert_eq!(SshTarget::parse(&target.url()).unwrap(), target);
        assert_eq!(SshTarget::parse("ssh://devbox").unwrap().url(), format!("ssh://devbox/{DEFAULT_PEER_PORT}"));
        let args = target.args();
        assert!(args.ends_with(&["-W".into(), "127.0.0.1:19000".into(), "build.example.com".into()]));
        assert!(args.contains(&"BatchMode=yes".to_string()));
    }

    #[test]
    fn rejects_anything_ssh_could_read_as_an_option() {
        for raw in [
            "ssh://", "ssh://-oProxyCommand=calc", "ssh://-l@host", "ssh://me@-host", "ssh://me:pw@host", "ssh://host:0", "ssh://host:x",
            "ssh://host/abc", "ssh://ho st", "ssh://a;b", "ws://host",
        ] {
            assert!(SshTarget::parse(raw).is_err(), "{raw}");
        }
    }

    #[test]
    fn explains_failures_and_stops_when_retrying_cannot_help() {
        assert!(!explain("me@host: Permission denied (publickey).\r\n").unwrap().1);
        assert!(!explain("No ED25519 host key is known\nHost key verification failed.\n").unwrap().1);
        assert!(explain("channel 0: open failed: connect failed: Connection refused\nstdio forwarding failed\n").unwrap().1);
        assert_eq!(explain("ssh: connect to host x port 22: Connection timed out\n").unwrap(), ("SSH: ssh: connect to host x port 22: Connection timed out".into(), true));
        assert_eq!(explain("\n"), None);
    }
}
