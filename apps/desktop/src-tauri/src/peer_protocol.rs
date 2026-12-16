use base64::Engine as _;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

pub const PEER_PROTOCOL_VERSION: u32 = 1;
pub const DEFAULT_PEER_PORT: u16 = 18420;
pub const PAIR_CODE_TTL_MS: u64 = 10 * 60 * 1000;
pub const MAX_PAIR_ATTEMPTS: u32 = 5;

pub type PeerEventSink = std::sync::Arc<dyn Fn(&str, Value) + Send + Sync>;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

pub fn sha256_hex(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    let mut out = String::with_capacity(64);
    for b in digest {
        use std::fmt::Write as _;
        let _ = write!(&mut out, "{b:02x}");
    }
    out
}

/// Constant-time equality for hex digests / secrets.
pub fn ct_eq(a: &str, b: &str) -> bool {
    let ab = a.as_bytes();
    let bb = b.as_bytes();
    if ab.len() != bb.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in ab.iter().zip(bb.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

pub fn random_token_url_safe(bytes: usize) -> Result<String, String> {
    let mut buf = vec![0u8; bytes];
    getrandom::getrandom(&mut buf).map_err(|e| format!("csprng error: {e}"))?;
    Ok(base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(buf))
}

pub fn random_pair_code() -> Result<String, String> {
    // Rejection sampling avoids modulo bias for 0..1_000_000.
    let limit = (u32::MAX / 1_000_000) * 1_000_000;
    loop {
        let mut buf = [0u8; 4];
        getrandom::getrandom(&mut buf).map_err(|e| format!("csprng error: {e}"))?;
        let n = u32::from_le_bytes(buf);
        if n < limit {
            return Ok(format!("{:06}", n % 1_000_000));
        }
    }
}

/// Build a `Command` that never flashes a console window on Windows
/// (CREATE_NO_WINDOW). The host is a GUI app, so a console child would
/// otherwise pop a window for the duration of the call — and detection
/// helpers like `find_tailscale_cli` probe several candidates per call.
fn quiet_command(program: &str) -> Command {
    let mut cmd = Command::new(program);
    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

pub fn local_hostname() -> String {
    if let Ok(h) = std::env::var("COMPUTERNAME") {
        let t = h.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Ok(h) = std::env::var("HOSTNAME") {
        let t = h.trim();
        if !t.is_empty() {
            return t.to_string();
        }
    }
    if let Ok(out) = quiet_command("hostname").output() {
        if out.status.success() {
            let s = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if !s.is_empty() {
                return s.trim_end_matches(".local").to_string();
            }
        }
    }
    "AURQIS-Host".to_string()
}

pub fn is_tailscale_ipv4(ip: Ipv4Addr) -> bool {
    let o = ip.octets();
    // Tailscale CGNAT range: 100.64.0.0/10 (100.64.0.0 - 100.127.255.255)
    o[0] == 100 && (o[1] & 0xc0) == 64
}

pub fn is_tailscale_ipv6(ip: Ipv6Addr) -> bool {
    let s = ip.segments();
    // Tailscale ULA range: fd7a:115c:a1e0::/48
    s[0] == 0xfd7a && s[1] == 0x115c && s[2] == 0xa1e0
}

pub fn is_tailnet_or_loopback_host(host: &str) -> bool {
    let trimmed = host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.')
        .to_ascii_lowercase();
    if trimmed.is_empty() {
        return false;
    }
    if trimmed == "localhost" {
        return true;
    }
    if trimmed.ends_with(".ts.net") {
        return true;
    }
    if let Ok(ip) = trimmed.parse::<IpAddr>() {
        return match ip {
            IpAddr::V4(v4) => v4.is_loopback() || is_tailscale_ipv4(v4),
            IpAddr::V6(v6) => v6.is_loopback() || is_tailscale_ipv6(v6),
        };
    }
    false
}

/// Validate and normalize a peer WebSocket URL.
/// - `wss://` is allowed for any valid host (e.g. Tailscale Serve / reverse proxy).
/// - `ws://` is restricted to Tailnet hosts (`100.64.0.0/10`, `fd7a:115c:a1e0::/48`,
///   `*.ts.net`) and loopback (`localhost`, `127.0.0.1`, `::1`).
/// - Also accepts `aurqis://host:port` (normalized to `ws://host:port/ws`) and
///   bare `host:port` (normalized to `ws://host:port/ws` when Tailnet/loopback).
/// - `ssh://[user@]host[:port][/AURQIS port]` connects through the user's ssh client.
pub fn validate_peer_ws_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("接続先 URL を入力してください".to_string());
    }
    if trimmed.starts_with("ssh://") {
        return Ok(crate::ssh_tunnel::SshTarget::parse(trimmed)?.url());
    }
    let normalized_input = if let Some(rest) = trimmed.strip_prefix("aurqis://") {
        format!("ws://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("aurqiss://") {
        format!("wss://{rest}")
    } else if !trimmed.contains("://") {
        format!("ws://{trimmed}")
    } else {
        trimmed.to_string()
    };

    let mut parsed =
        url::Url::parse(&normalized_input).map_err(|_| "有効な接続先 URL を入力してください".to_string())?;
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("URL にユーザー名やパスワードを含めることはできません".to_string());
    }
    if parsed.fragment().is_some() {
        return Err("URL にフラグメント（#…）を含めることはできません".to_string());
    }
    let host = parsed
        .host_str()
        .ok_or_else(|| "有効なホスト名を指定してください".to_string())?;

    match parsed.scheme() {
        "wss" => {}
        "ws" => {
            if !is_tailnet_or_loopback_host(host) {
                return Err(
                    "セキュリティのため ws:// は Tailnet（100.64.0.0/10・*.ts.net）または localhost のみ許可されます。外部ホストには wss:// を使用してください。"
                        .to_string(),
                );
            }
        }
        _ => {
            return Err("ws://、wss://、または aurqis:// 形式の URL を指定してください".to_string());
        }
    }

    if parsed.path().is_empty() || parsed.path() == "/" {
        parsed.set_path("/ws");
    }
    // Pairing query params are never kept as part of the persistent WS URL.
    parsed.set_query(None);
    Ok(parsed.to_string())
}

/// Parse a copy-pasted pairing string such as:
///   `aurqis://100.80.12.34:18420?code=482910&name=mac-mini`
/// or a plain URL. Returns `(ws_url, optional_code, optional_name)`.
pub fn parse_pair_input(raw: &str) -> Result<(String, Option<String>, Option<String>), String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("接続先 URL または接続文字列を入力してください".to_string());
    }
    let probe_input = if let Some(rest) = trimmed.strip_prefix("aurqis://") {
        format!("ws://{rest}")
    } else if let Some(rest) = trimmed.strip_prefix("aurqiss://") {
        format!("wss://{rest}")
    } else if !trimmed.contains("://") {
        format!("ws://{trimmed}")
    } else {
        trimmed.to_string()
    };

    let parsed = url::Url::parse(&probe_input)
        .map_err(|_| "有効な接続先 URL または接続文字列を入力してください".to_string())?;
    let mut code: Option<String> = None;
    let mut name: Option<String> = None;
    for (k, v) in parsed.query_pairs() {
        if k == "code" && !v.trim().is_empty() {
            code = Some(v.trim().to_string());
        } else if k == "name" && !v.trim().is_empty() {
            name = Some(v.trim().to_string());
        }
    }
    let ws_url = validate_peer_ws_url(&probe_input)?;
    Ok((ws_url, code, name))
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailnetInfo {
    pub host_name: String,
    pub os: String,
    pub tailscale_running: bool,
    pub tailscale_ips: Vec<String>,
    pub ipv4: Option<String>,
    pub dns_name: Option<String>,
    pub recommended_host: Option<String>,
    pub default_port: u16,
}

pub fn find_tailscale_cli() -> Option<String> {
    let candidates: Vec<&str> = if cfg!(target_os = "macos") {
        vec![
            "tailscale",
            "/Applications/Tailscale.app/Contents/MacOS/Tailscale",
            "/opt/homebrew/bin/tailscale",
            "/usr/local/bin/tailscale",
        ]
    } else if cfg!(windows) {
        vec![
            "tailscale",
            r"C:\Program Files\Tailscale\tailscale.exe",
            r"C:\Program Files (x86)\Tailscale\tailscale.exe",
        ]
    } else {
        vec!["tailscale", "/usr/bin/tailscale", "/usr/local/bin/tailscale"]
    };

    for cand in candidates {
        let ok = quiet_command(cand)
            .arg("version")
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if ok {
            return Some(cand.to_string());
        }
    }
    None
}

fn scan_tailscale_ipv4_fallback() -> Vec<String> {
    let mut found = Vec::new();
    let output = if cfg!(windows) {
        quiet_command("ipconfig").output().ok()
    } else if cfg!(target_os = "macos") {
        quiet_command("ifconfig").output().ok()
    } else {
        quiet_command("ip").args(["-4", "addr"]).output().ok()
    };
    let Some(out) = output else { return found };
    if !out.status.success() {
        return found;
    }
    let text = String::from_utf8_lossy(&out.stdout);
    for token in text.split(|c: char| !(c.is_ascii_digit() || c == '.')) {
        if let Ok(v4) = token.parse::<Ipv4Addr>() {
            if is_tailscale_ipv4(v4) {
                let s = v4.to_string();
                if !found.contains(&s) {
                    found.push(s);
                }
            }
        }
    }
    found
}

/// Detect this machine's Tailscale IP / MagicDNS name.
pub fn detect_tailnet_info() -> TailnetInfo {
    let mut host_name = local_hostname();
    let mut tailscale_running = false;
    let mut tailscale_ips: Vec<String> = Vec::new();
    let mut dns_name: Option<String> = None;

    if let Some(cli) = find_tailscale_cli() {
        if let Ok(out) = quiet_command(&cli).args(["status", "--json"]).output() {
            if out.status.success() {
                if let Ok(v) = serde_json::from_slice::<Value>(&out.stdout) {
                    let backend_state = v
                        .get("BackendState")
                        .and_then(Value::as_str)
                        .unwrap_or("");
                    tailscale_running = backend_state == "Running";
                    if let Some(self_node) = v.get("Self") {
                        if let Some(hn) = self_node
                            .get("HostName")
                            .and_then(Value::as_str)
                            .map(str::trim)
                            .filter(|s| !s.is_empty())
                        {
                            host_name = hn.to_string();
                        }
                        if let Some(dn) = self_node
                            .get("DNSName")
                            .and_then(Value::as_str)
                            .map(|s| s.trim().trim_end_matches('.'))
                            .filter(|s| !s.is_empty())
                        {
                            dns_name = Some(dn.to_string());
                        }
                        if let Some(arr) = self_node.get("TailscaleIPs").and_then(Value::as_array) {
                            for item in arr {
                                if let Some(s) = item.as_str() {
                                    let s = s.trim().to_string();
                                    if !s.is_empty() && !tailscale_ips.contains(&s) {
                                        tailscale_ips.push(s);
                                    }
                                }
                            }
                        }
                    }
                }
            }
        }
    }

    if tailscale_ips.is_empty() {
        let fallback = scan_tailscale_ipv4_fallback();
        if !fallback.is_empty() {
            tailscale_running = true;
            tailscale_ips = fallback;
        }
    }

    let ipv4 = tailscale_ips
        .iter()
        .find(|s| s.parse::<Ipv4Addr>().map(is_tailscale_ipv4).unwrap_or(false))
        .cloned();
    let recommended_host = dns_name.clone().or_else(|| ipv4.clone());

    TailnetInfo {
        host_name,
        os: std::env::consts::OS.to_string(),
        tailscale_running,
        tailscale_ips,
        ipv4,
        dns_name,
        recommended_host,
        default_port: DEFAULT_PEER_PORT,
    }
}

pub fn build_pair_uri(host: &str, port: u16, code: &str, name: &str) -> String {
    let encoded_name = url::form_urlencoded::byte_serialize(name.as_bytes()).collect::<String>();
    let host_fmt = if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    };
    format!("aurqis://{host_fmt}:{port}?code={code}&name={encoded_name}")
}

pub fn host_info_json(host_id: &str, host_name: &str, default_root: &str) -> Value {
    json!({
        "id": host_id,
        "name": host_name,
        "os": std::env::consts::OS,
        "version": env!("CARGO_PKG_VERSION"),
        "defaultRoot": default_root,
    })
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailnetPeerCandidate {
    pub host_name: String,
    pub dns_name: Option<String>,
    pub ipv4: String,
    pub os: String,
    pub online: bool,
    pub same_user: bool,
}

fn read_tailscale_status_json() -> Result<Value, String> {
    let cli = find_tailscale_cli().ok_or_else(|| {
        "Tailscale CLI が見つかりませんでした。Tailscale をインストールして起動してください。"
            .to_string()
    })?;
    let out = quiet_command(&cli)
        .args(["status", "--json"])
        .output()
        .map_err(|e| format!("tailscale status の実行に失敗しました: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Tailscale が起動していません".to_string()
        } else {
            format!("tailscale status が失敗しました: {stderr}")
        });
    }
    serde_json::from_slice::<Value>(&out.stdout)
        .map_err(|e| format!("tailscale status の JSON 解析に失敗しました: {e}"))
}

fn is_tagged_node(node: &Value) -> bool {
    node.get("Tags")
        .and_then(Value::as_array)
        .map(|arr| !arr.is_empty())
        .unwrap_or(false)
}

fn node_user_id(node: &Value) -> Option<u64> {
    node.get("UserID").and_then(Value::as_u64).filter(|&id| id > 0)
}

/// Parse online peer candidates from `tailscale status --json`.
/// Excludes self, offline peers, and peers without a Tailscale IPv4 address.
/// `same_user` is true only when both Self and Peer have matching non-zero UserIDs,
/// the peer is not a ShareeNode, and the peer has no Tailscale ACL Tags.
pub fn parse_tailnet_status_peers(status: &Value) -> (Option<u64>, Vec<TailnetPeerCandidate>) {
    let self_node = status.get("Self");
    let self_user_id = self_node.and_then(node_user_id);
    let self_tagged = self_node.map(is_tagged_node).unwrap_or(false);
    let self_ips: std::collections::HashSet<String> = self_node
        .and_then(|n| n.get("TailscaleIPs"))
        .and_then(Value::as_array)
        .map(|arr| {
            arr.iter()
                .filter_map(Value::as_str)
                .map(|s| s.trim().to_string())
                .collect()
        })
        .unwrap_or_default();

    let mut out = Vec::new();
    let Some(peers_map) = status.get("Peer").and_then(Value::as_object) else {
        return (self_user_id, out);
    };

    for peer in peers_map.values() {
        let online = peer.get("Online").and_then(Value::as_bool).unwrap_or(false);
        if !online {
            continue;
        }
        let ips: Vec<String> = peer
            .get("TailscaleIPs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_string())
                    .filter(|s| !s.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        if ips.iter().any(|ip| self_ips.contains(ip)) {
            continue;
        }
        let Some(ipv4) = ips
            .iter()
            .find(|s| s.parse::<Ipv4Addr>().map(is_tailscale_ipv4).unwrap_or(false))
            .cloned()
        else {
            continue;
        };

        let host_name = peer
            .get("HostName")
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .unwrap_or(&ipv4)
            .to_string();
        let dns_name = peer
            .get("DNSName")
            .and_then(Value::as_str)
            .map(|s| s.trim().trim_end_matches('.'))
            .filter(|s| !s.is_empty())
            .map(str::to_string);
        let os = peer
            .get("OS")
            .and_then(Value::as_str)
            .map(str::trim)
            .unwrap_or("")
            .to_string();
        let sharee = peer
            .get("ShareeNode")
            .and_then(Value::as_bool)
            .unwrap_or(false);
        let peer_user_id = node_user_id(peer);
        let same_user = !self_tagged
            && !sharee
            && !is_tagged_node(peer)
            && self_user_id.is_some()
            && peer_user_id == self_user_id;

        out.push(TailnetPeerCandidate {
            host_name,
            dns_name,
            ipv4,
            os,
            online,
            same_user,
        });
    }

    out.sort_by(|a, b| {
        b.same_user
            .cmp(&a.same_user)
            .then_with(|| a.host_name.to_lowercase().cmp(&b.host_name.to_lowercase()))
            .then_with(|| a.ipv4.cmp(&b.ipv4))
    });
    (self_user_id, out)
}

pub fn list_tailnet_peers() -> Result<(Option<u64>, Vec<TailnetPeerCandidate>), String> {
    let status = read_tailscale_status_json()?;
    let backend_state = status
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("");
    if backend_state != "Running" {
        return Err("Tailscale が接続状態（Running）ではありません".to_string());
    }
    Ok(parse_tailnet_status_peers(&status))
}

/// Pure verifier for unit testing and production use: checks whether `remote_ip`
/// belongs to an online, non-sharee, non-tagged Tailscale peer owned by the same
/// Tailscale user (`Self.UserID == Peer.UserID`).
pub fn verify_same_tailnet_user_in_status(status: &Value, remote_ip: IpAddr) -> Option<String> {
    let is_ts_ip = match remote_ip {
        IpAddr::V4(v4) => is_tailscale_ipv4(v4),
        IpAddr::V6(v6) => is_tailscale_ipv6(v6),
    };
    if !is_ts_ip {
        return None;
    }
    let self_node = status.get("Self")?;
    if is_tagged_node(self_node) {
        return None;
    }
    let self_user_id = node_user_id(self_node)?;
    let peers_map = status.get("Peer").and_then(Value::as_object)?;
    let remote_str = remote_ip.to_string();

    for peer in peers_map.values() {
        if !peer.get("Online").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        if peer.get("ShareeNode").and_then(Value::as_bool).unwrap_or(false) {
            continue;
        }
        if is_tagged_node(peer) {
            continue;
        }
        let matches_ip = peer
            .get("TailscaleIPs")
            .and_then(Value::as_array)
            .map(|arr| {
                arr.iter()
                    .filter_map(Value::as_str)
                    .any(|s| s.trim() == remote_str)
            })
            .unwrap_or(false);
        if !matches_ip {
            continue;
        }
        if node_user_id(peer) == Some(self_user_id) {
            let name = peer
                .get("HostName")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .unwrap_or(&remote_str)
                .to_string();
            return Some(name);
        }
        return None;
    }
    None
}

/// Production same-user Tailscale check for an incoming TCP peer IP.
/// Non-Tailscale IPs (including loopback / LAN) always return `Ok(None)`.
pub fn verify_same_tailnet_user_ip(remote_ip: IpAddr) -> Result<Option<String>, String> {
    let is_ts_ip = match remote_ip {
        IpAddr::V4(v4) => is_tailscale_ipv4(v4),
        IpAddr::V6(v6) => is_tailscale_ipv6(v6),
    };
    if !is_ts_ip {
        return Ok(None);
    }
    let status = read_tailscale_status_json()?;
    let backend_state = status
        .get("BackendState")
        .and_then(Value::as_str)
        .unwrap_or("");
    if backend_state != "Running" {
        return Ok(None);
    }
    Ok(verify_same_tailnet_user_in_status(&status, remote_ip))
}

#[derive(Clone, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleServeStatus {
    pub available: bool,
    pub active: bool,
    pub https_url: Option<String>,
    pub wss_url: Option<String>,
    pub https_port: Option<u16>,
    pub target_port: Option<u16>,
    pub dns_name: Option<String>,
    pub error: Option<String>,
}

fn parse_serve_proxy_port(proxy: &str) -> Option<u16> {
    let trimmed = proxy.trim();
    if trimmed.is_empty() || trimmed.starts_with('/') {
        return None;
    }
    let normalized = if let Some(rest) = trimmed.strip_prefix("https+insecure://") {
        format!("https://{rest}")
    } else if !trimmed.contains("://") {
        format!("http://{trimmed}")
    } else {
        trimmed.to_string()
    };
    let parsed = url::Url::parse(&normalized).ok()?;
    match parsed.scheme() {
        "http" | "https" | "ws" | "wss" => {}
        _ => return None,
    }
    let host = parsed.host_str()?;
    if !is_tailnet_or_loopback_host(host) {
        return None;
    }
    parsed.port_or_known_default()
}

fn split_web_host_port(key: &str) -> Option<(Option<String>, u16)> {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return None;
    }
    let (raw_host, port) = if let Some((h, p)) = trimmed.rsplit_once(':') {
        if let Ok(port) = p.trim().parse::<u16>() {
            (h, port)
        } else {
            (trimmed, 443)
        }
    } else {
        (trimmed, 443)
    };
    let host = raw_host
        .trim()
        .trim_start_matches('[')
        .trim_end_matches(']')
        .trim_end_matches('.');
    let host_opt = if host.is_empty() || host == "${TS_CERT_DOMAIN}" {
        None
    } else {
        Some(host.to_string())
    };
    Some((host_opt, port))
}

fn format_url_host(host: &str) -> String {
    if host.contains(':') && !host.starts_with('[') {
        format!("[{host}]")
    } else {
        host.to_string()
    }
}

fn collect_serve_sections(json: &Value) -> Vec<&serde_json::Map<String, Value>> {
    let mut sections = Vec::new();
    if let Some(root) = json.as_object() {
        sections.push(root);
        if let Some(fg) = root.get("Foreground").and_then(Value::as_object) {
            for entry in fg.values() {
                if let Some(obj) = entry.as_object() {
                    sections.push(obj);
                }
            }
        }
    }
    sections
}

/// Pure parser for `tailscale serve status --json` output.
/// Matches `Web` HTTPS handlers (`/` or `/ws`) proxying to `127.0.0.1`, `localhost`,
/// or a Tailscale IP, and builds `httpsUrl` / `wssUrl` using the Web host or `dns_name`.
pub fn parse_tailscale_serve_status(
    json: &Value,
    expected_port: u16,
    dns_name: Option<&str>,
) -> TailscaleServeStatus {
    let normalized_dns = dns_name
        .map(|s| s.trim().trim_end_matches('.'))
        .filter(|s| !s.is_empty())
        .map(str::to_string);

    // Candidate key: (port_rank [0 for 443, 1 otherwise], mount_rank [0 for "/", 1 for "/ws"], https_port)
    #[derive(Clone)]
    struct Candidate {
        port_rank: u8,
        mount_rank: u8,
        https_port: u16,
        host: Option<String>,
        target_port: u16,
    }

    impl Candidate {
        fn better_than(&self, other: &Self) -> bool {
            (self.port_rank, self.mount_rank, self.https_port)
                < (other.port_rank, other.mount_rank, other.https_port)
        }
    }

    let mut best_active: Option<Candidate> = None;
    let mut best_other: Option<Candidate> = None;

    for section in collect_serve_sections(json) {
        let Some(web_map) = section.get("Web").and_then(Value::as_object) else {
            continue;
        };
        let tcp_map = section.get("TCP").and_then(Value::as_object);

        for (host_port, web_cfg) in web_map {
            let Some((entry_host, https_port)) = split_web_host_port(host_port) else {
                continue;
            };
            let port_key = https_port.to_string();
            if let Some(tcp_entry) = tcp_map.and_then(|m| m.get(&port_key)) {
                let is_http = tcp_entry.get("HTTP").and_then(Value::as_bool) == Some(true);
                let is_https = tcp_entry.get("HTTPS").and_then(Value::as_bool) == Some(true);
                if is_http && !is_https {
                    continue;
                }
            } else if https_port == 80 {
                continue;
            }

            let Some(handlers) = web_cfg.get("Handlers").and_then(Value::as_object) else {
                continue;
            };

            let resolved_host = entry_host.or_else(|| normalized_dns.clone());
            for (mount_path, handler_val) in handlers {
                let mount_rank = match mount_path.as_str() {
                    "/" => 0,
                    "/ws" | "/ws/" => 1,
                    _ => continue,
                };
                let Some(proxy) = handler_val.get("Proxy").and_then(Value::as_str) else {
                    continue;
                };
                let Some(target_port) = parse_serve_proxy_port(proxy) else {
                    continue;
                };
                let cand = Candidate {
                    port_rank: if https_port == 443 { 0 } else { 1 },
                    mount_rank,
                    https_port,
                    host: resolved_host.clone(),
                    target_port,
                };
                if target_port == expected_port {
                    if best_active
                        .as_ref()
                        .map_or(true, |cur| cand.better_than(cur))
                    {
                        best_active = Some(cand);
                    }
                } else if best_other
                    .as_ref()
                    .map_or(true, |cur| cand.better_than(cur))
                {
                    best_other = Some(cand);
                }
            }
        }
    }

    if let Some(active) = best_active {
        let effective_dns = normalized_dns.clone().or_else(|| active.host.clone());
        if let Some(host) = active.host.or(normalized_dns) {
            let formatted_host = format_url_host(&host);
            let (https_url, wss_url) = if active.https_port == 443 {
                (
                    format!("https://{formatted_host}"),
                    format!("wss://{formatted_host}/ws"),
                )
            } else {
                (
                    format!("https://{formatted_host}:{}", active.https_port),
                    format!("wss://{formatted_host}:{}/ws", active.https_port),
                )
            };
            return TailscaleServeStatus {
                available: true,
                active: true,
                https_url: Some(https_url),
                wss_url: Some(wss_url),
                https_port: Some(active.https_port),
                target_port: Some(active.target_port),
                dns_name: effective_dns,
                error: None,
            };
        }
        return TailscaleServeStatus {
            available: true,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: Some(active.https_port),
            target_port: Some(active.target_port),
            dns_name: None,
            error: Some(
                "Tailscale の MagicDNS ホスト名が取得できませんでした。Tailscale 管理コンソール（Admin Console）の DNS 設定で MagicDNS と HTTPS Certificates を有効にしてください。"
                    .to_string(),
            ),
        };
    }

    if let Some(other) = best_other {
        return TailscaleServeStatus {
            available: true,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: Some(other.https_port),
            target_port: Some(other.target_port),
            dns_name: normalized_dns.or(other.host),
            error: None,
        };
    }

    TailscaleServeStatus {
        available: true,
        active: false,
        https_url: None,
        wss_url: None,
        https_port: None,
        target_port: None,
        dns_name: normalized_dns,
        error: None,
    }
}

fn spawn_output_reader<R: std::io::Read + Send + 'static>(
    mut reader: R,
) -> std::thread::JoinHandle<String> {
    std::thread::spawn(move || {
        let mut buf = Vec::new();
        let _ = reader.read_to_end(&mut buf);
        String::from_utf8_lossy(&buf).to_string()
    })
}

fn run_command_with_timeout(
    cli: &str,
    args: &[&str],
    timeout: Duration,
) -> Result<(bool, String, String), String> {
    let mut child = quiet_command(&cli)
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| format!("コマンドの起動に失敗しました: {e}"))?;

    let stdout_handle = child.stdout.take().map(spawn_output_reader);
    let stderr_handle = child.stderr.take().map(spawn_output_reader);

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break Ok(st),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    break Err("timed out");
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = stdout_handle.map(|h| h.join());
                let _ = stderr_handle.map(|h| h.join());
                return Err(format!("コマンド待機に失敗しました: {e}"));
            }
        }
    };

    let stdout = stdout_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();
    let stderr = stderr_handle
        .and_then(|h| h.join().ok())
        .unwrap_or_default();

    match status {
        Ok(st) => Ok((st.success(), stdout, stderr)),
        Err(_) => {
            let detail = [stderr.trim(), stdout.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            if detail.is_empty() {
                Err("tailscale コマンドがタイムアウトしました".to_string())
            } else {
                Err(format!("tailscale コマンドがタイムアウトしました: {detail}"))
            }
        }
    }
}

fn format_serve_cli_error(action: &str, detail: &str) -> String {
    let lower = detail.to_ascii_lowercase();
    if lower.contains("access denied")
        || lower.contains("serve config denied")
        || lower.contains("permission")
        || lower.contains("operator")
    {
        return format!(
            "{action}に失敗しました（操作権限が不足しています）。Linux では `sudo tailscale set --operator=$USER` を実行するか、Tailscale アプリの権限および Tailscale 管理コンソール（Admin Console）の MagicDNS・HTTPS Certificates 設定を確認してください。\n詳細: {detail}"
        );
    }
    if detail.trim().is_empty() {
        format!(
            "{action}に失敗しました。Tailscale 管理コンソール（Admin Console）の DNS 設定で「MagicDNS」および「HTTPS Certificates」が有効になっているか確認してください。"
        )
    } else {
        format!(
            "{action}に失敗しました。Tailscale 管理コンソール（Admin Console）の DNS 設定で「MagicDNS」および「HTTPS Certificates」が有効になっているか確認してください。\n詳細: {detail}"
        )
    }
}

pub fn get_tailscale_serve_status(expected_port: u16) -> TailscaleServeStatus {
    let Some(cli) = find_tailscale_cli() else {
        return TailscaleServeStatus {
            available: false,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: None,
            target_port: None,
            dns_name: None,
            error: Some(
                "Tailscale CLI が見つかりませんでした。Tailscale をインストールして起動してください。"
                    .to_string(),
            ),
        };
    };

    let info = detect_tailnet_info();
    if !info.tailscale_running {
        return TailscaleServeStatus {
            available: false,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: None,
            target_port: None,
            dns_name: info.dns_name,
            error: Some(
                "Tailscale が起動していないか未接続です。Tailscale に接続してから再試行してください。"
                    .to_string(),
            ),
        };
    }

    match run_command_with_timeout(&cli, &["serve", "status", "--json"], Duration::from_secs(5)) {
        Ok((true, stdout, _)) => {
            let trimmed = stdout.trim();
            let val = if trimmed.is_empty() || trimmed == "null" {
                json!({})
            } else {
                match serde_json::from_str::<Value>(trimmed) {
                    Ok(v) => v,
                    Err(e) => {
                        return TailscaleServeStatus {
                            available: false,
                            active: false,
                            https_url: None,
                            wss_url: None,
                            https_port: None,
                            target_port: None,
                            dns_name: info.dns_name,
                            error: Some(format!("tailscale serve status の JSON 解析に失敗しました: {e}")),
                        };
                    }
                }
            };
            parse_tailscale_serve_status(&val, expected_port, info.dns_name.as_deref())
        }
        Ok((false, stdout, stderr)) => {
            let detail = [stderr.trim(), stdout.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            TailscaleServeStatus {
                available: false,
                active: false,
                https_url: None,
                wss_url: None,
                https_port: None,
                target_port: None,
                dns_name: info.dns_name,
                error: Some(if detail.is_empty() {
                    "tailscale serve status の取得に失敗しました".to_string()
                } else {
                    format!("tailscale serve status の取得に失敗しました: {detail}")
                }),
            }
        }
        Err(err) => TailscaleServeStatus {
            available: false,
            active: false,
            https_url: None,
            wss_url: None,
            https_port: None,
            target_port: None,
            dns_name: info.dns_name,
            error: Some(err),
        },
    }
}

pub fn enable_tailscale_serve(port: u16, https_port: u16) -> Result<TailscaleServeStatus, String> {
    let cli = find_tailscale_cli().ok_or_else(|| {
        "Tailscale CLI が見つかりませんでした。Tailscale をインストールして起動してください。"
            .to_string()
    })?;
    let info = detect_tailnet_info();
    if !info.tailscale_running {
        return Err(
            "Tailscale が起動していません。Tailscale に接続してから再試行してください。"
                .to_string(),
        );
    }
    if info.dns_name.is_none() {
        return Err(
            "Tailscale の MagicDNS ホスト名が検出できませんでした。Tailscale 管理コンソール（Admin Console）の DNS 設定で「MagicDNS」と「HTTPS Certificates」を有効にしてから再試行してください。"
                .to_string(),
        );
    }

    let https_arg = format!("--https={https_port}");
    let target_arg = format!("http://127.0.0.1:{port}");
    match run_command_with_timeout(
        &cli,
        &["serve", "--bg", &https_arg, &target_arg],
        Duration::from_secs(12),
    ) {
        Ok((true, _, _)) => Ok(get_tailscale_serve_status(port)),
        Ok((false, stdout, stderr)) => {
            let detail = [stderr.trim(), stdout.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            Err(format_serve_cli_error("Tailscale Serve (HTTPS 公開) の有効化", &detail))
        }
        Err(err) => Err(format_serve_cli_error(
            "Tailscale Serve (HTTPS 公開) の有効化",
            &err,
        )),
    }
}

pub fn disable_tailscale_serve(
    https_port: u16,
    expected_port: u16,
) -> Result<TailscaleServeStatus, String> {
    let cli = find_tailscale_cli().ok_or_else(|| {
        "Tailscale CLI が見つかりませんでした。Tailscale をインストールして起動してください。"
            .to_string()
    })?;
    let https_arg = format!("--https={https_port}");
    match run_command_with_timeout(&cli, &["serve", &https_arg, "off"], Duration::from_secs(10)) {
        Ok((true, _, _)) => Ok(get_tailscale_serve_status(expected_port)),
        Ok((false, stdout, stderr)) => {
            let detail = [stderr.trim(), stdout.trim()]
                .into_iter()
                .filter(|s| !s.is_empty())
                .collect::<Vec<_>>()
                .join(" / ");
            Err(if detail.is_empty() {
                "Tailscale Serve の停止に失敗しました".to_string()
            } else {
                format!("Tailscale Serve の停止に失敗しました: {detail}")
            })
        }
        Err(err) => Err(format!("Tailscale Serve の停止に失敗しました: {err}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_tailnet_and_loopback_ws_urls() {
        assert_eq!(
            validate_peer_ws_url("ws://100.64.0.1:18420").unwrap(),
            "ws://100.64.0.1:18420/ws"
        );
        assert_eq!(
            validate_peer_ws_url("ws://100.127.255.254:18420/ws").unwrap(),
            "ws://100.127.255.254:18420/ws"
        );
        assert_eq!(
            validate_peer_ws_url("ws://mac-mini.tail1234.ts.net:18420").unwrap(),
            "ws://mac-mini.tail1234.ts.net:18420/ws"
        );
        assert_eq!(
            validate_peer_ws_url("ws://127.0.0.1:18420").unwrap(),
            "ws://127.0.0.1:18420/ws"
        );
        assert_eq!(
            validate_peer_ws_url("wss://example.com/ws").unwrap(),
            "wss://example.com/ws"
        );
        assert_eq!(
            validate_peer_ws_url("aurqis://100.80.1.2:18420?code=123456").unwrap(),
            "ws://100.80.1.2:18420/ws"
        );
    }

    #[test]
    fn rejects_non_tailnet_plaintext_ws_urls() {
        assert!(validate_peer_ws_url("ws://example.com:18420").is_err());
        assert!(validate_peer_ws_url("ws://192.168.1.10:18420").is_err());
        assert!(validate_peer_ws_url("ws://100.63.255.255:18420").is_err());
        assert!(validate_peer_ws_url("ws://100.128.0.1:18420").is_err());
        assert!(validate_peer_ws_url("ws://user:pass@100.80.1.2:18420").is_err());
    }

    #[test]
    fn parses_pair_uri_with_code_and_name() {
        let (ws, code, name) =
            parse_pair_input("aurqis://mac-mini.tail1.ts.net:18420?code=048291&name=Mac%20Mini")
                .unwrap();
        assert_eq!(ws, "ws://mac-mini.tail1.ts.net:18420/ws");
        assert_eq!(code.as_deref(), Some("048291"));
        assert_eq!(name.as_deref(), Some("Mac Mini"));
    }

    #[test]
    fn random_code_is_six_digits() {
        for _ in 0..20 {
            let c = random_pair_code().unwrap();
            assert_eq!(c.len(), 6);
            assert!(c.chars().all(|ch| ch.is_ascii_digit()));
        }
    }

    #[test]
    fn parses_tailnet_peers_and_verifies_same_user_strictly() {
        let status = json!({
            "BackendState": "Running",
            "Self": {
                "HostName": "my-macbook",
                "UserID": 42,
                "TailscaleIPs": ["100.64.0.10", "fd7a:115c:a1e0::10"]
            },
            "Peer": {
                "node-same": {
                    "HostName": "mac-mini",
                    "DNSName": "mac-mini.tail123.ts.net.",
                    "OS": "macOS",
                    "Online": true,
                    "UserID": 42,
                    "ShareeNode": false,
                    "TailscaleIPs": ["100.64.0.20"]
                },
                "node-other-user": {
                    "HostName": "teammate-pc",
                    "OS": "windows",
                    "Online": true,
                    "UserID": 99,
                    "ShareeNode": false,
                    "TailscaleIPs": ["100.64.0.21"]
                },
                "node-sharee": {
                    "HostName": "shared-box",
                    "OS": "linux",
                    "Online": true,
                    "UserID": 42,
                    "ShareeNode": true,
                    "TailscaleIPs": ["100.64.0.22"]
                },
                "node-tagged": {
                    "HostName": "ci-runner",
                    "OS": "linux",
                    "Online": true,
                    "UserID": 42,
                    "Tags": ["tag:ci"],
                    "TailscaleIPs": ["100.64.0.23"]
                },
                "node-offline": {
                    "HostName": "sleeping-pc",
                    "OS": "windows",
                    "Online": false,
                    "UserID": 42,
                    "TailscaleIPs": ["100.64.0.24"]
                }
            }
        });

        let (uid, peers) = parse_tailnet_status_peers(&status);
        assert_eq!(uid, Some(42));
        assert_eq!(peers.len(), 4);
        assert_eq!(peers[0].host_name, "mac-mini");
        assert!(peers[0].same_user);
        assert_eq!(peers[0].dns_name.as_deref(), Some("mac-mini.tail123.ts.net"));
        for p in &peers[1..] {
            assert!(!p.same_user, "peer {} must not be same_user", p.host_name);
        }

        // Same-user verifier allows only online non-sharee non-tagged same-user Tailscale IP
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "100.64.0.20".parse().unwrap()).as_deref(),
            Some("mac-mini")
        );
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "100.64.0.21".parse().unwrap()),
            None
        );
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "100.64.0.22".parse().unwrap()),
            None
        );
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "100.64.0.23".parse().unwrap()),
            None
        );
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "100.64.0.24".parse().unwrap()),
            None
        );
        assert_eq!(
            verify_same_tailnet_user_in_status(&status, "127.0.0.1".parse().unwrap()),
            None
        );
    }

    #[test]
    fn parse_tailscale_serve_status_handles_empty_config() {
        let st = parse_tailscale_serve_status(&json!({}), 18420, Some("mac-mini.tail123.ts.net."));
        assert_eq!(
            st,
            TailscaleServeStatus {
                available: true,
                active: false,
                https_url: None,
                wss_url: None,
                https_port: None,
                target_port: None,
                dns_name: Some("mac-mini.tail123.ts.net".to_string()),
                error: None,
            }
        );

        let st_null = parse_tailscale_serve_status(&Value::Null, 18420, None);
        assert!(st_null.available);
        assert!(!st_null.active);
        assert_eq!(st_null.https_url, None);
        assert_eq!(st_null.wss_url, None);
    }

    #[test]
    fn parse_tailscale_serve_status_handles_active_443_mapping() {
        let cfg = json!({
            "TCP": {
                "443": { "HTTPS": true }
            },
            "Web": {
                "mac-mini.tail123.ts.net:443": {
                    "Handlers": {
                        "/": {
                            "Proxy": "http://127.0.0.1:18420"
                        }
                    }
                }
            }
        });
        let st = parse_tailscale_serve_status(&cfg, 18420, Some("mac-mini.tail123.ts.net"));
        assert!(st.available);
        assert!(st.active);
        assert_eq!(st.https_url.as_deref(), Some("https://mac-mini.tail123.ts.net"));
        assert_eq!(st.wss_url.as_deref(), Some("wss://mac-mini.tail123.ts.net/ws"));
        assert_eq!(st.https_port, Some(443));
        assert_eq!(st.target_port, Some(18420));
        assert_eq!(st.dns_name.as_deref(), Some("mac-mini.tail123.ts.net"));
        assert_eq!(st.error, None);

        // Also supports localhost and Tailscale IP targets as well as ":443" host fallback
        let cfg_ts_ip = json!({
            "Web": {
                ":443": {
                    "Handlers": {
                        "/ws": {
                            "Proxy": "http://100.64.0.12:18420"
                        }
                    }
                }
            }
        });
        let st_ts = parse_tailscale_serve_status(&cfg_ts_ip, 18420, Some("win-pc.tail9.ts.net"));
        assert!(st_ts.active);
        assert_eq!(st_ts.https_url.as_deref(), Some("https://win-pc.tail9.ts.net"));
        assert_eq!(st_ts.wss_url.as_deref(), Some("wss://win-pc.tail9.ts.net/ws"));
    }

    #[test]
    fn parse_tailscale_serve_status_handles_custom_8443_mapping() {
        let cfg = json!({
            "TCP": {
                "8443": { "HTTPS": true }
            },
            "Web": {
                "mac-mini.tail123.ts.net:8443": {
                    "Handlers": {
                        "/": {
                            "Proxy": "http://localhost:18420"
                        }
                    }
                }
            }
        });
        let st = parse_tailscale_serve_status(&cfg, 18420, None);
        assert!(st.available);
        assert!(st.active);
        assert_eq!(
            st.https_url.as_deref(),
            Some("https://mac-mini.tail123.ts.net:8443")
        );
        assert_eq!(
            st.wss_url.as_deref(),
            Some("wss://mac-mini.tail123.ts.net:8443/ws")
        );
        assert_eq!(st.https_port, Some(8443));
        assert_eq!(st.target_port, Some(18420));
        assert_eq!(st.dns_name.as_deref(), Some("mac-mini.tail123.ts.net"));
    }

    #[test]
    fn parse_tailscale_serve_status_handles_different_target_port() {
        let cfg = json!({
            "TCP": {
                "80": { "HTTP": true },
                "443": { "HTTPS": true }
            },
            "Web": {
                "mac-mini.tail123.ts.net:80": {
                    "Handlers": {
                        "/": { "Proxy": "http://127.0.0.1:18420" }
                    }
                },
                "mac-mini.tail123.ts.net:443": {
                    "Handlers": {
                        "/": { "Proxy": "http://127.0.0.1:9999" }
                    }
                }
            }
        });
        let st = parse_tailscale_serve_status(&cfg, 18420, Some("mac-mini.tail123.ts.net"));
        assert!(st.available);
        assert!(!st.active);
        assert_eq!(st.https_url, None);
        assert_eq!(st.wss_url, None);
        assert_eq!(st.https_port, Some(443));
        assert_eq!(st.target_port, Some(9999));
        assert_eq!(st.error, None);
    }
}
