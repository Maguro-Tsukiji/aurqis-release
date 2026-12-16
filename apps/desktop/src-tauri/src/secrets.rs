use serde_json::{json, Map, Value};
use std::collections::HashMap;
use std::fmt::Write as _;
use std::fs::{self, OpenOptions};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};

static TMP_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Write a secret file atomically via a temp file in the same directory
/// followed by rename.
///
/// On Unix, the temp file is created with mode `0o600` (owner read/write
/// only) so the secret is never world- or group-readable at any point.
/// On Windows, Phase 1 relies on the default user-profile ACLs.
pub(crate) fn write_secret_file(path: &Path, content: &[u8]) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            fs::create_dir_all(parent)
                .map_err(|e| format!("create secret parent dir {}: {e}", parent.display()))?;
        }
    }

    let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
    let pid = std::process::id();
    let base = path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("secret");
    let tmp_path = path.with_file_name(format!(".{base}.{pid}.{n}.tmp"));

    let write_res: Result<(), String> = (|| {
        #[cfg(unix)]
        let mut file = {
            use std::os::unix::fs::OpenOptionsExt;
            OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&tmp_path)
                .map_err(|e| format!("create temp secret file {}: {e}", tmp_path.display()))?
        };

        #[cfg(not(unix))]
        let mut file = OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("create temp secret file {}: {e}", tmp_path.display()))?;

        file.write_all(content)
            .map_err(|e| format!("write temp secret file {}: {e}", tmp_path.display()))?;
        file.sync_all()
            .map_err(|e| format!("sync temp secret file {}: {e}", tmp_path.display()))?;
        Ok(())
    })();

    if let Err(err) = write_res {
        let _ = fs::remove_file(&tmp_path);
        return Err(err);
    }

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Err(e) = fs::set_permissions(&tmp_path, fs::Permissions::from_mode(0o600)) {
            let _ = fs::remove_file(&tmp_path);
            return Err(format!("chmod temp secret file {}: {e}", tmp_path.display()));
        }
    }

    if let Err(e) = fs::rename(&tmp_path, path) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("rename secret file {}: {e}", path.display()));
    }

    Ok(())
}

/// Tighten permissions on an existing secret file to `0o600` on Unix.
/// Missing files are ignored; non-Unix platforms are a no-op.
pub(crate) fn tighten_secret_permissions(path: &Path) -> Result<(), String> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        match fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("tighten permissions {}: {e}", path.display())),
        }
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Ok(())
    }
}

/// Remove the legacy derived `decision-env.json` file on startup if present.
pub(crate) fn remove_legacy_decision_env(data_dir: &Path) -> Result<(), String> {
    let path = data_dir.join("decision-env.json");
    match fs::remove_file(&path) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("remove legacy {}: {e}", path.display())),
    }
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionAdapterManifest {
    pub(crate) id: String,
    pub(crate) kind: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) name: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) protocol: String,
    pub(crate) transport: DecisionTransport,
    #[serde(default)]
    pub(crate) credentials: Vec<DecisionManifestCredential>,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionTransport {
    #[serde(rename = "type", default)]
    #[allow(dead_code)]
    pub(crate) kind: String,
    pub(crate) url: String,
    #[serde(default)]
    pub(crate) model: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) auth: String,
}

#[derive(Clone, Debug, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionManifestCredential {
    pub(crate) key: String,
    #[serde(default)]
    #[allow(dead_code)]
    pub(crate) label: String,
    #[serde(default)]
    pub(crate) secret: bool,
}

/// Discover decision adapter manifests from the given roots in order.
/// Later roots (e.g. user app-data `decision-adapters/`) win on `id` clash.
/// Malformed manifests are silently skipped.
pub(crate) fn load_decision_manifests_from_roots(
    roots: &[PathBuf],
) -> HashMap<String, DecisionAdapterManifest> {
    let mut manifests = HashMap::new();
    for root in roots {
        let Ok(entries) = fs::read_dir(root) else { continue };
        let mut dirs: Vec<_> = entries.flatten().collect();
        dirs.sort_by_key(|e| e.file_name());
        for entry in dirs {
            let Ok(raw) = fs::read_to_string(entry.path().join("decision-adapter.json")) else {
                continue;
            };
            let Ok(m) = serde_json::from_str::<DecisionAdapterManifest>(&raw) else {
                continue;
            };
            if m.kind != "decision"
                || m.id.trim().is_empty()
                || m.transport.url.trim().is_empty()
                || m.transport.model.trim().is_empty()
            {
                continue;
            }
            manifests.insert(m.id.clone(), m);
        }
    }
    manifests
}

#[derive(Clone, Default, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct DecisionCredStore {
    #[serde(default)]
    pub(crate) selected_adapter: String,
    #[serde(default)]
    pub(crate) credentials: HashMap<String, HashMap<String, String>>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DecisionEnv {
    pub(crate) url: String,
    pub(crate) model: String,
    pub(crate) api_key: String,
}

pub(crate) fn load_decision_cred_store(path: &Path) -> DecisionCredStore {
    let Ok(raw) = fs::read_to_string(path) else {
        return DecisionCredStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub(crate) fn save_decision_cred_store(
    path: &Path,
    store: &DecisionCredStore,
) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    write_secret_file(path, raw.as_bytes())
}

/// Update credentials for a single decision adapter.
/// Values are trimmed; empty strings remove keys; empty adapter entries are dropped.
pub(crate) fn update_decision_creds(
    path: &Path,
    adapter_id: &str,
    values: HashMap<String, String>,
) -> Result<(), String> {
    let adapter_id = adapter_id.trim();
    if adapter_id.is_empty() {
        return Err("adapterId must not be empty".to_string());
    }
    let mut store = load_decision_cred_store(path);
    let entry = store
        .credentials
        .entry(adapter_id.to_string())
        .or_default();
    for (k, v) in values {
        let key = k.trim();
        if key.is_empty() {
            continue;
        }
        let val = v.trim();
        if val.is_empty() {
            entry.remove(key);
        } else {
            entry.insert(key.to_string(), val.to_string());
        }
    }
    if entry.is_empty() {
        store.credentials.remove(adapter_id);
    }
    save_decision_cred_store(path, &store)
}

/// Save the selected decision adapter ID (trimmed; empty clears selection).
/// Returns `(selected, changed)`. When the stored selection already matches,
/// this is a no-op so callers avoid unnecessary file rewrites and adapter restarts.
pub(crate) fn update_selected_decision_adapter(
    path: &Path,
    adapter_id: &str,
) -> Result<(String, bool), String> {
    let selected = adapter_id.trim().to_string();
    let mut store = load_decision_cred_store(path);
    if store.selected_adapter == selected {
        return Ok((selected, false));
    }
    store.selected_adapter = selected.clone();
    save_decision_cred_store(path, &store)?;
    Ok((selected, true))
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub(crate) struct DecisionSyncSummary {
    pub(crate) selected_adapter: String,
    pub(crate) synced_adapters: Vec<String>,
    pub(crate) synced_keys: usize,
}

/// Build the Rust-to-Rust Tailnet peer sync payload for decision adapters.
/// Never returned to the frontend WebView; only transmitted between authenticated
/// paired AURQIS Rust hosts over Tailnet.
pub(crate) fn export_decision_sync_payload(
    store: &DecisionCredStore,
    adapter_id: Option<&str>,
) -> Value {
    let filter = adapter_id.map(str::trim).filter(|s| !s.is_empty());
    let mut creds_obj = Map::new();
    for (aid, map) in &store.credentials {
        if let Some(target) = filter {
            if aid != target {
                continue;
            }
        }
        let mut clean_map = Map::new();
        for (k, v) in map {
            let key = k.trim();
            let val = v.trim();
            if !key.is_empty() && !val.is_empty() {
                clean_map.insert(key.to_string(), Value::String(val.to_string()));
            }
        }
        if !clean_map.is_empty() {
            creds_obj.insert(aid.clone(), Value::Object(clean_map));
        }
    }
    let selected = match filter {
        Some(target) => {
            if store.selected_adapter == target {
                Some(store.selected_adapter.clone())
            } else {
                None
            }
        }
        None => Some(store.selected_adapter.clone()),
    };
    let mut payload = Map::new();
    if let Some(sel) = selected {
        payload.insert("selectedAdapter".to_string(), Value::String(sel));
    }
    payload.insert("credentials".to_string(), Value::Object(creds_obj));
    Value::Object(payload)
}

/// Merge incoming peer-synced decision adapter credentials and selection into
/// the local store atomically. Non-empty keys overwrite matching keys while
/// preserving unrelated adapters; empty values are ignored during sync so a
/// partial sync never wipes existing local secrets.
pub(crate) fn merge_decision_cred_store(
    path: &Path,
    incoming_selected: Option<&str>,
    incoming_creds: &HashMap<String, HashMap<String, String>>,
) -> Result<DecisionSyncSummary, String> {
    let mut store = load_decision_cred_store(path);
    let mut changed = false;
    let mut synced_adapters: Vec<String> = Vec::new();
    let mut synced_keys: usize = 0;

    for (raw_aid, map) in incoming_creds {
        let aid = raw_aid.trim();
        if aid.is_empty() {
            continue;
        }
        let mut adapter_keys = 0usize;
        let entry = store.credentials.entry(aid.to_string()).or_default();
        for (k, v) in map {
            let key = k.trim();
            let val = v.trim();
            if key.is_empty() || val.is_empty() {
                continue;
            }
            if entry.get(key).map(String::as_str) != Some(val) {
                changed = true;
            }
            entry.insert(key.to_string(), val.to_string());
            adapter_keys += 1;
            synced_keys += 1;
        }
        if adapter_keys > 0 {
            synced_adapters.push(aid.to_string());
        } else if entry.is_empty() {
            store.credentials.remove(aid);
        }
    }
    synced_adapters.sort();

    if let Some(raw_sel) = incoming_selected {
        let sel = raw_sel.trim();
        if !sel.is_empty() && store.selected_adapter != sel {
            store.selected_adapter = sel.to_string();
            changed = true;
        }
    }

    if changed {
        save_decision_cred_store(path, &store)?;
    }
    Ok(DecisionSyncSummary {
        selected_adapter: store.selected_adapter,
        synced_adapters,
        synced_keys,
    })
}

/// Build the frontend-safe credential state JSON:
/// ```json
/// {
///   "selectedAdapter": "...",
///   "adapters": {
///     "<adapterId>": {
///       "setKeys": ["..."],
///       "publicValues": { "<nonSecretKey>": "<value>" }
///     }
///   }
/// }
/// ```
/// Only keys explicitly declared in the adapter's manifest with `secret == false`
/// (including omitted `secret`, which defaults to `false`) are exposed in `publicValues`.
/// Keys with `secret == true` or keys absent from the manifest are NEVER included.
pub(crate) fn build_decision_cred_state_json(
    store: &DecisionCredStore,
    manifests: &HashMap<String, DecisionAdapterManifest>,
) -> Value {
    let mut adapters_obj = Map::new();
    for (adapter_id, creds) in &store.credentials {
        let mut set_keys: Vec<String> = creds
            .iter()
            .filter(|(_, v)| !v.trim().is_empty())
            .map(|(k, _)| k.clone())
            .collect();
        if set_keys.is_empty() {
            continue;
        }
        set_keys.sort();

        let mut public_values = Map::new();
        if let Some(manifest) = manifests.get(adapter_id) {
            for decl in &manifest.credentials {
                if !decl.secret {
                    if let Some(val) = creds.get(&decl.key) {
                        let trimmed = val.trim();
                        if !trimmed.is_empty() {
                            public_values
                                .insert(decl.key.clone(), Value::String(trimmed.to_string()));
                        }
                    }
                }
            }
        }

        adapters_obj.insert(
            adapter_id.clone(),
            json!({
                "setKeys": set_keys,
                "publicValues": public_values,
            }),
        );
    }

    json!({
        "selectedAdapter": store.selected_adapter,
        "adapters": adapters_obj,
    })
}

/// Resolve the endpoint URL, model, and API key for either the overridden adapter
/// or the currently selected decision adapter.
pub(crate) fn resolve_decision_env_from(
    store: &DecisionCredStore,
    manifests: &HashMap<String, DecisionAdapterManifest>,
    override_adapter_id: Option<&str>,
) -> Result<DecisionEnv, String> {
    let adapter_id = override_adapter_id
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| store.selected_adapter.trim());
    if adapter_id.is_empty() {
        return Err("no decision adapter selected".to_string());
    }
    let manifest = manifests
        .get(adapter_id)
        .ok_or_else(|| format!("unknown decision adapter: {adapter_id}"))?;
    let creds = store
        .credentials
        .get(adapter_id)
        .ok_or_else(|| format!("missing credentials for decision adapter: {adapter_id}"))?;

    let api_key = creds.get("apiKey").map(|s| s.trim()).unwrap_or("");
    if api_key.is_empty() {
        return Err(format!("missing apiKey for decision adapter: {adapter_id}"));
    }

    let mut url = manifest.transport.url.clone();
    let mut keys: Vec<&String> = creds.keys().collect();
    keys.sort();
    for key in keys {
        if let Some(val) = creds.get(key) {
            let trimmed = val.trim();
            if !trimmed.is_empty() {
                url = url.replace(&format!("{{{key}}}"), trimmed);
            }
        }
    }
    if url.trim().is_empty() || url.contains('{') {
        return Err(format!(
            "unresolved placeholder in decision adapter url for {adapter_id}"
        ));
    }

    Ok(DecisionEnv {
        url,
        model: manifest.transport.model.clone(),
        api_key: api_key.to_string(),
    })
}

#[derive(Clone, Default, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct MobileRelaySecretFile {
    #[serde(default)]
    home_secret: String,
}

pub(crate) fn generate_random_hex_secret() -> Result<String, String> {
    let mut buf = [0u8; 16];
    getrandom::getrandom(&mut buf).map_err(|e| format!("csprng error: {e}"))?;
    let mut hex = String::with_capacity(32);
    for byte in buf {
        let _ = write!(&mut hex, "{byte:02x}");
    }
    Ok(hex)
}

pub(crate) fn load_mobile_relay_secret(path: &Path) -> Result<Option<String>, String> {
    let raw = match fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("read mobile relay secret: {e}")),
    };
    let parsed: MobileRelaySecretFile =
        serde_json::from_str(&raw).map_err(|e| format!("parse mobile relay secret: {e}"))?;
    let trimmed = parsed.home_secret.trim();
    if trimmed.is_empty() {
        Ok(None)
    } else {
        Ok(Some(trimmed.to_string()))
    }
}

pub(crate) fn ensure_mobile_relay_secret(
    path: &Path,
    legacy_secret: Option<&str>,
) -> Result<String, String> {
    if let Some(existing) = load_mobile_relay_secret(path)? {
        return Ok(existing);
    }
    let secret = match legacy_secret.map(str::trim).filter(|s| !s.is_empty()) {
        Some(legacy) => legacy.to_string(),
        None => generate_random_hex_secret()?,
    };
    let payload = MobileRelaySecretFile {
        home_secret: secret.clone(),
    };
    let raw = serde_json::to_string_pretty(&payload).map_err(|e| e.to_string())?;
    write_secret_file(path, raw.as_bytes())?;
    Ok(secret)
}

/// One paired remote peer device stored on the Host side. Only the SHA-256 hash
/// of the issued device token is stored; raw tokens never live on disk on Host.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerHostClientRecord {
    pub(crate) name: String,
    pub(crate) token_hash: String,
    pub(crate) paired_at: u64,
    pub(crate) last_seen: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub(crate) push: Option<crate::push::PushTarget>,
}

#[derive(Clone, Default, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerHostStore {
    #[serde(default)]
    pub(crate) host_id: String,
    #[serde(default)]
    pub(crate) clients: HashMap<String, PeerHostClientRecord>,
}

pub(crate) fn load_peer_host_store(path: &Path) -> PeerHostStore {
    let Ok(raw) = fs::read_to_string(path) else {
        return PeerHostStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub(crate) fn save_peer_host_store(path: &Path, store: &PeerHostStore) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    write_secret_file(path, raw.as_bytes())
}

pub(crate) fn ensure_peer_host_id(path: &Path) -> Result<PeerHostStore, String> {
    let mut store = load_peer_host_store(path);
    if store.host_id.trim().is_empty() {
        store.host_id = generate_random_hex_secret()?;
        save_peer_host_store(path, &store)?;
    }
    Ok(store)
}

/// One remote peer's authentication credential stored on the Client side
/// (`peer-client-tokens.json`, `0o600` on Unix). Never exposed to frontend JS.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerClientTokenRecord {
    pub(crate) device_id: String,
    pub(crate) token: String,
}

#[derive(Clone, Default, Debug, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct PeerClientTokenStore {
    #[serde(default)]
    pub(crate) peers: HashMap<String, PeerClientTokenRecord>,
}

pub(crate) fn load_peer_client_tokens(path: &Path) -> PeerClientTokenStore {
    let Ok(raw) = fs::read_to_string(path) else {
        return PeerClientTokenStore::default();
    };
    serde_json::from_str(&raw).unwrap_or_default()
}

pub(crate) fn save_peer_client_tokens(
    path: &Path,
    store: &PeerClientTokenStore,
) -> Result<(), String> {
    let raw = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    write_secret_file(path, raw.as_bytes())
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{SystemTime, UNIX_EPOCH};

    fn make_temp_dir(label: &str) -> PathBuf {
        let n = TMP_COUNTER.fetch_add(1, Ordering::Relaxed);
        let pid = std::process::id();
        let nanos = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0);
        let dir = std::env::temp_dir().join(format!("aurqis2-secrets-test-{label}-{pid}-{nanos}-{n}"));
        fs::create_dir_all(&dir).expect("create temp test dir");
        dir
    }

    fn write_manifest(root: &Path, folder: &str, json: &str) {
        let dir = root.join(folder);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("decision-adapter.json"), json).unwrap();
    }

    #[test]
    fn atomic_write_and_tighten_permissions() {
        let dir = make_temp_dir("perms");
        let file = dir.join("secret.json");

        write_secret_file(&file, b"{\"k\":\"v1\"}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"k\":\"v1\"}");

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Overwrite atomically
        write_secret_file(&file, b"{\"k\":\"v2\"}").unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), "{\"k\":\"v2\"}");

        // No stray temp files left behind
        let entries: Vec<_> = fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name())
            .collect();
        assert_eq!(entries.len(), 1);

        // Tighten loose permissions on an existing file
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            fs::set_permissions(&file, fs::Permissions::from_mode(0o644)).unwrap();
            let loose = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(loose, 0o644);

            tighten_secret_permissions(&file).unwrap();
            let tightened = fs::metadata(&file).unwrap().permissions().mode() & 0o777;
            assert_eq!(tightened, 0o600);
        }

        // Missing file is a no-op
        tighten_secret_permissions(&dir.join("does-not-exist.json")).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decision_creds_storage_public_values_filtering_and_resolution() {
        let dir = make_temp_dir("decision");
        let built_in = dir.join("builtin");
        let user_dir = dir.join("user");
        let store_path = dir.join("decision-credentials.json");

        write_manifest(
            &built_in,
            "clef-flash",
            r#"{
                "id": "clef-flash",
                "kind": "decision",
                "name": "Clef-flash",
                "protocol": "system-one",
                "transport": {
                    "type": "http",
                    "url": "https://api.cloudflare.com/client/v4/accounts/{accountId}/ai/run/@cf/cloudflare/clef-flash",
                    "model": "@cf/cloudflare/clef-flash",
                    "auth": "bearer"
                },
                "credentials": [
                    { "key": "accountId", "label": "Account ID" },
                    { "key": "apiKey", "label": "API Token", "secret": true },
                    { "key": "region", "label": "Region", "secret": false }
                ]
            }"#,
        );
        // Malformed manifest should be silently skipped
        write_manifest(&built_in, "broken", "{ not valid json");
        // User override of built-in manifest wins on id clash
        write_manifest(
            &user_dir,
            "clef-override",
            r#"{
                "id": "clef-flash",
                "kind": "decision",
                "name": "Clef-flash Custom",
                "transport": {
                    "type": "http",
                    "url": "https://custom.example/{accountId}/run",
                    "model": "custom-clef"
                },
                "credentials": [
                    { "key": "accountId", "label": "Account ID" },
                    { "key": "apiKey", "label": "API Token", "secret": true },
                    { "key": "region", "label": "Region", "secret": false }
                ]
            }"#,
        );

        let manifests = load_decision_manifests_from_roots(&[built_in, user_dir]);
        assert_eq!(manifests.len(), 1);
        assert_eq!(manifests["clef-flash"].transport.model, "custom-clef");

        // Store credentials including a secret key, public keys, and an undeclared key
        let mut vals = HashMap::new();
        vals.insert("accountId".to_string(), "  acct-123  ".to_string());
        vals.insert("apiKey".to_string(), "  sk-super-secret  ".to_string());
        vals.insert("region".to_string(), "apac".to_string());
        vals.insert("undeclaredSecret".to_string(), "must-not-leak".to_string());
        update_decision_creds(&store_path, "clef-flash", vals).unwrap();

        // Also store credentials for an unknown adapter (no manifest)
        let mut unknown_vals = HashMap::new();
        unknown_vals.insert("accountId".to_string(), "x".to_string());
        update_decision_creds(&store_path, "unknown-adapter", unknown_vals).unwrap();

        let (selected, changed) = update_selected_decision_adapter(&store_path, "  clef-flash ").unwrap();
        assert_eq!(selected, "clef-flash");
        assert!(changed);

        // Unchanged selection is a no-op (changed == false)
        let (selected_again, changed_again) =
            update_selected_decision_adapter(&store_path, "clef-flash").unwrap();
        assert_eq!(selected_again, "clef-flash");
        assert!(!changed_again);

        let store = load_decision_cred_store(&store_path);
        let state_json = build_decision_cred_state_json(&store, &manifests);
        assert_eq!(state_json["selectedAdapter"], "clef-flash");

        // Check clef-flash setKeys and publicValues
        let clef = &state_json["adapters"]["clef-flash"];
        let set_keys: Vec<&str> = clef["setKeys"]
            .as_array()
            .unwrap()
            .iter()
            .map(|v| v.as_str().unwrap())
            .collect();
        assert_eq!(set_keys, vec!["accountId", "apiKey", "region", "undeclaredSecret"]);

        let public_vals = clef["publicValues"].as_object().unwrap();
        assert_eq!(public_vals.get("accountId").and_then(Value::as_str), Some("acct-123"));
        assert_eq!(public_vals.get("region").and_then(Value::as_str), Some("apac"));
        // secret: true and undeclared keys must NEVER appear in publicValues
        assert!(!public_vals.contains_key("apiKey"));
        assert!(!public_vals.contains_key("undeclaredSecret"));

        // Unknown adapter has no manifest -> publicValues must be empty
        let unknown_pub = state_json["adapters"]["unknown-adapter"]["publicValues"]
            .as_object()
            .unwrap();
        assert!(unknown_pub.is_empty());

        // Resolve env using selected adapter
        let resolved = resolve_decision_env_from(&store, &manifests, None).unwrap();
        assert_eq!(
            resolved,
            DecisionEnv {
                url: "https://custom.example/acct-123/run".to_string(),
                model: "custom-clef".to_string(),
                api_key: "sk-super-secret".to_string(),
            }
        );

        // Deleting accountId causes unresolved placeholder error
        let mut del_acct = HashMap::new();
        del_acct.insert("accountId".to_string(), "   ".to_string());
        update_decision_creds(&store_path, "clef-flash", del_acct).unwrap();
        let store_no_acct = load_decision_cred_store(&store_path);
        let err = resolve_decision_env_from(&store_no_acct, &manifests, None).unwrap_err();
        assert!(err.contains("unresolved placeholder"), "unexpected err: {err}");

        // Restore accountId, delete apiKey -> missing apiKey error
        let mut swap = HashMap::new();
        swap.insert("accountId".to_string(), "acct-123".to_string());
        swap.insert("apiKey".to_string(), "".to_string());
        update_decision_creds(&store_path, "clef-flash", swap).unwrap();
        let store_no_key = load_decision_cred_store(&store_path);
        let err = resolve_decision_env_from(&store_no_key, &manifests, None).unwrap_err();
        assert!(err.contains("missing apiKey"), "unexpected err: {err}");

        // Deleting all keys removes the adapter entry
        let mut clear_all = HashMap::new();
        clear_all.insert("accountId".to_string(), "".to_string());
        clear_all.insert("region".to_string(), "".to_string());
        clear_all.insert("undeclaredSecret".to_string(), "".to_string());
        update_decision_creds(&store_path, "clef-flash", clear_all).unwrap();
        let store_empty = load_decision_cred_store(&store_path);
        assert!(!store_empty.credentials.contains_key("clef-flash"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn legacy_decision_env_cleanup() {
        let dir = make_temp_dir("legacy-cleanup");
        let legacy = dir.join("decision-env.json");
        fs::write(&legacy, "{\"url\":\"https://x\",\"model\":\"m\",\"apiKey\":\"k\"}").unwrap();
        assert!(legacy.exists());

        remove_legacy_decision_env(&dir).unwrap();
        assert!(!legacy.exists());

        // Second call when missing is a no-op
        remove_legacy_decision_env(&dir).unwrap();

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn mobile_relay_secret_migration_idempotence_and_csprng() {
        let dir = make_temp_dir("mobile-secret");

        // 1. Fresh generation when absent and no legacy secret
        let path_fresh = dir.join("fresh-secret.json");
        assert_eq!(load_mobile_relay_secret(&path_fresh).unwrap(), None);

        let generated = ensure_mobile_relay_secret(&path_fresh, None).unwrap();
        assert_eq!(generated.len(), 32);
        assert!(generated.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_eq!(
            load_mobile_relay_secret(&path_fresh).unwrap().as_deref(),
            Some(generated.as_str())
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(&path_fresh).unwrap().permissions().mode() & 0o777;
            assert_eq!(mode, 0o600);
        }

        // Idempotent: calling ensure again (even with a legacy secret) keeps existing
        let again = ensure_mobile_relay_secret(&path_fresh, Some("ignored-legacy")).unwrap();
        assert_eq!(again, generated);

        // 2. Migration from legacy secret
        let path_legacy = dir.join("legacy-secret.json");
        let migrated = ensure_mobile_relay_secret(&path_legacy, Some("  deadbeef1234  ")).unwrap();
        assert_eq!(migrated, "deadbeef1234");
        assert_eq!(
            load_mobile_relay_secret(&path_legacy).unwrap().as_deref(),
            Some("deadbeef1234")
        );

        // 3. Blank legacy secret triggers fresh CSPRNG generation
        let path_blank = dir.join("blank-legacy.json");
        let blank_gen = ensure_mobile_relay_secret(&path_blank, Some("   ")).unwrap();
        assert_eq!(blank_gen.len(), 32);
        assert!(blank_gen.chars().all(|c| matches!(c, '0'..='9' | 'a'..='f')));
        assert_ne!(blank_gen, generated);

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn set_decision_adapter_unchanged_is_noop() {
        let dir = make_temp_dir("adapter-noop");
        let store_path = dir.join("decision-credentials.json");

        // Clearing selection when nothing is stored yet is a no-op and does not create the file
        let (sel, changed) = update_selected_decision_adapter(&store_path, "   ").unwrap();
        assert_eq!(sel, "");
        assert!(!changed);
        assert!(!store_path.exists());

        // Setting a new selection writes the file and reports changed = true
        let (sel, changed) = update_selected_decision_adapter(&store_path, " jev ").unwrap();
        assert_eq!(sel, "jev");
        assert!(changed);
        assert!(store_path.exists());

        #[cfg(unix)]
        let before_ino = {
            use std::os::unix::fs::MetadataExt;
            fs::metadata(&store_path).unwrap().ino()
        };

        // Re-setting the exact same selection (even with surrounding whitespace) does not rewrite
        let (sel, changed) = update_selected_decision_adapter(&store_path, "jev  ").unwrap();
        assert_eq!(sel, "jev");
        assert!(!changed);

        #[cfg(unix)]
        {
            use std::os::unix::fs::MetadataExt;
            let after_ino = fs::metadata(&store_path).unwrap().ino();
            assert_eq!(after_ino, before_ino, "unchanged selection must not rewrite file");
        }

        // Changing to another adapter writes and reports changed = true
        let (sel, changed) = update_selected_decision_adapter(&store_path, "clef-flash").unwrap();
        assert_eq!(sel, "clef-flash");
        assert!(changed);
        assert_eq!(load_decision_cred_store(&store_path).selected_adapter, "clef-flash");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn decision_sync_export_and_merge_roundtrip() {
        let dir = make_temp_dir("decision-sync");
        let src_path = dir.join("src-decision.json");
        let dst_path = dir.join("dst-decision.json");

        update_decision_creds(
            &src_path,
            "clef-flash",
            HashMap::from([
                ("accountId".to_string(), "acc-123".to_string()),
                ("apiKey".to_string(), "cf-secret-token".to_string()),
            ]),
        )
        .unwrap();
        update_decision_creds(
            &src_path,
            "jev",
            HashMap::from([("apiKey".to_string(), "jev-secret-key".to_string())]),
        )
        .unwrap();
        update_selected_decision_adapter(&src_path, "clef-flash").unwrap();

        // Pre-populate unrelated local adapter on dst to verify merge preserves it
        update_decision_creds(
            &dst_path,
            "custom-local",
            HashMap::from([("apiKey".to_string(), "local-keep".to_string())]),
        )
        .unwrap();

        let src_store = load_decision_cred_store(&src_path);
        let full_payload = export_decision_sync_payload(&src_store, None);
        assert_eq!(full_payload["selectedAdapter"], "clef-flash");
        assert_eq!(full_payload["credentials"]["clef-flash"]["accountId"], "acc-123");
        assert_eq!(full_payload["credentials"]["clef-flash"]["apiKey"], "cf-secret-token");
        assert_eq!(full_payload["credentials"]["jev"]["apiKey"], "jev-secret-key");

        let single_payload = export_decision_sync_payload(&src_store, Some("jev"));
        assert!(single_payload.get("selectedAdapter").is_none());
        assert!(single_payload["credentials"].get("clef-flash").is_none());
        assert_eq!(single_payload["credentials"]["jev"]["apiKey"], "jev-secret-key");

        let incoming: HashMap<String, HashMap<String, String>> =
            serde_json::from_value(full_payload["credentials"].clone()).unwrap();
        let summary = merge_decision_cred_store(
            &dst_path,
            full_payload["selectedAdapter"].as_str(),
            &incoming,
        )
        .unwrap();
        assert_eq!(summary.selected_adapter, "clef-flash");
        assert_eq!(summary.synced_adapters, vec!["clef-flash", "jev"]);
        assert_eq!(summary.synced_keys, 3);

        let dst_store = load_decision_cred_store(&dst_path);
        assert_eq!(dst_store.selected_adapter, "clef-flash");
        assert_eq!(dst_store.credentials["clef-flash"]["apiKey"], "cf-secret-token");
        assert_eq!(dst_store.credentials["jev"]["apiKey"], "jev-secret-key");
        assert_eq!(dst_store.credentials["custom-local"]["apiKey"], "local-keep");

        let _ = fs::remove_dir_all(&dir);
    }
}
