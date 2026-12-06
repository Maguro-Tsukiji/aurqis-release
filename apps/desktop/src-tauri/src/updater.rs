use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};
use tauri::{AppHandle, Emitter, State};

#[cfg(desktop)]
use tauri_plugin_updater::UpdaterExt;

const UPDATER_EVENT: &str = "updater:status";
const INITIAL_CHECK_DELAY: Duration = Duration::from_secs(20);
const HOURLY_CHECK_INTERVAL: Duration = Duration::from_secs(3600);
const PROGRESS_EMIT_INTERVAL: Duration = Duration::from_millis(120);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum UpdaterStatus {
    Idle,
    Checking,
    UpToDate,
    Available,
    Downloading,
    Installing,
    Unconfigured,
    Error,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdaterSnapshot {
    pub current_version: String,
    pub configured: bool,
    pub status: UpdaterStatus,
    pub available_version: Option<String>,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub last_checked_at: Option<u64>,
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
    pub error: Option<String>,
}

impl UpdaterSnapshot {
    fn new(current_version: String, configured: bool) -> Self {
        Self {
            current_version,
            configured,
            status: if configured {
                UpdaterStatus::Idle
            } else {
                UpdaterStatus::Unconfigured
            },
            available_version: None,
            release_notes: None,
            release_date: None,
            last_checked_at: None,
            downloaded_bytes: 0,
            total_bytes: None,
            error: None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum InFlightOp {
    Checking,
    Installing,
}

#[derive(Debug)]
enum BeginCheck {
    Proceed,
    Unconfigured { snapshot: UpdaterSnapshot, changed: bool },
    AlreadyInFlight(UpdaterSnapshot),
    PluginUnavailable(UpdaterSnapshot),
}

enum BeginInstall {
    #[cfg(desktop)]
    UsePending {
        update: Box<tauri_plugin_updater::Update>,
        snapshot: UpdaterSnapshot,
    },
    NeedRecheck(UpdaterSnapshot),
    Unconfigured(UpdaterSnapshot),
    AlreadyInFlight,
    PluginUnavailable(UpdaterSnapshot),
}

struct UpdaterInner {
    snapshot: UpdaterSnapshot,
    plugin_ready: bool,
    in_flight: Option<InFlightOp>,
    #[cfg(desktop)]
    pending_update: Option<tauri_plugin_updater::Update>,
}

impl UpdaterInner {
    fn new(current_version: String) -> Self {
        Self {
            snapshot: UpdaterSnapshot::new(current_version, false),
            plugin_ready: false,
            in_flight: None,
            #[cfg(desktop)]
            pending_update: None,
        }
    }

    fn init(&mut self, configured: bool, plugin_ready: bool) {
        self.plugin_ready = plugin_ready;
        self.snapshot.configured = configured;
        if !configured {
            self.snapshot.status = UpdaterStatus::Unconfigured;
            self.snapshot.error = None;
        } else if self.snapshot.status == UpdaterStatus::Unconfigured {
            self.snapshot.status = UpdaterStatus::Idle;
        }
    }

    fn try_begin_check(&mut self, configured: bool) -> BeginCheck {
        self.snapshot.configured = configured;
        if !configured {
            let changed = self.snapshot.status != UpdaterStatus::Unconfigured
                || self.snapshot.error.is_some();
            self.snapshot.status = UpdaterStatus::Unconfigured;
            self.snapshot.available_version = None;
            self.snapshot.release_notes = None;
            self.snapshot.release_date = None;
            self.snapshot.downloaded_bytes = 0;
            self.snapshot.total_bytes = None;
            self.snapshot.error = None;
            #[cfg(desktop)]
            {
                self.pending_update = None;
            }
            return BeginCheck::Unconfigured {
                snapshot: self.snapshot.clone(),
                changed,
            };
        }

        if self.in_flight.is_some()
            || matches!(
                self.snapshot.status,
                UpdaterStatus::Downloading | UpdaterStatus::Installing
            )
        {
            return BeginCheck::AlreadyInFlight(self.snapshot.clone());
        }

        if !self.plugin_ready {
            self.snapshot.status = UpdaterStatus::Error;
            self.snapshot.error = Some("updater plugin not initialized".to_string());
            return BeginCheck::PluginUnavailable(self.snapshot.clone());
        }

        self.in_flight = Some(InFlightOp::Checking);
        self.snapshot.status = UpdaterStatus::Checking;
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        BeginCheck::Proceed
    }

    fn finish_check_available_fields(
        &mut self,
        version: String,
        release_notes: Option<String>,
        release_date: Option<String>,
        checked_at: u64,
    ) -> UpdaterSnapshot {
        self.in_flight = None;
        self.snapshot.status = UpdaterStatus::Available;
        self.snapshot.available_version = Some(version);
        self.snapshot.release_notes = release_notes;
        self.snapshot.release_date = release_date;
        self.snapshot.last_checked_at = Some(checked_at);
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.snapshot.clone()
    }

    fn finish_check_up_to_date(&mut self, checked_at: u64) -> UpdaterSnapshot {
        self.in_flight = None;
        self.snapshot.status = UpdaterStatus::UpToDate;
        self.snapshot.available_version = None;
        self.snapshot.release_notes = None;
        self.snapshot.release_date = None;
        self.snapshot.last_checked_at = Some(checked_at);
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        #[cfg(desktop)]
        {
            self.pending_update = None;
        }
        self.snapshot.clone()
    }

    fn finish_check_error(&mut self, err: String, checked_at: u64) -> UpdaterSnapshot {
        self.in_flight = None;
        self.snapshot.status = UpdaterStatus::Error;
        self.snapshot.available_version = None;
        self.snapshot.release_notes = None;
        self.snapshot.release_date = None;
        self.snapshot.last_checked_at = Some(checked_at);
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = Some(err);
        #[cfg(desktop)]
        {
            self.pending_update = None;
        }
        self.snapshot.clone()
    }

    fn try_begin_install(&mut self, configured: bool) -> BeginInstall {
        self.snapshot.configured = configured;
        if !configured {
            self.snapshot.status = UpdaterStatus::Unconfigured;
            self.snapshot.error = None;
            #[cfg(desktop)]
            {
                self.pending_update = None;
            }
            return BeginInstall::Unconfigured(self.snapshot.clone());
        }

        if self.in_flight.is_some()
            || matches!(
                self.snapshot.status,
                UpdaterStatus::Downloading | UpdaterStatus::Installing
            )
        {
            return BeginInstall::AlreadyInFlight;
        }

        if !self.plugin_ready {
            self.snapshot.status = UpdaterStatus::Error;
            self.snapshot.error = Some("updater plugin not initialized".to_string());
            return BeginInstall::PluginUnavailable(self.snapshot.clone());
        }

        self.in_flight = Some(InFlightOp::Installing);
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;

        #[cfg(desktop)]
        if let Some(update) = self.pending_update.take() {
            self.snapshot.status = UpdaterStatus::Downloading;
            return BeginInstall::UsePending {
                update: Box::new(update),
                snapshot: self.snapshot.clone(),
            };
        }

        self.snapshot.status = UpdaterStatus::Checking;
        BeginInstall::NeedRecheck(self.snapshot.clone())
    }

    fn start_download_after_recheck(
        &mut self,
        version: String,
        release_notes: Option<String>,
        release_date: Option<String>,
        checked_at: u64,
    ) -> UpdaterSnapshot {
        self.snapshot.status = UpdaterStatus::Downloading;
        self.snapshot.available_version = Some(version);
        self.snapshot.release_notes = release_notes;
        self.snapshot.release_date = release_date;
        self.snapshot.last_checked_at = Some(checked_at);
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = None;
        self.snapshot.clone()
    }

    fn update_download_progress(
        &mut self,
        downloaded_bytes: u64,
        total_bytes: Option<u64>,
    ) -> UpdaterSnapshot {
        self.snapshot.status = UpdaterStatus::Downloading;
        self.snapshot.downloaded_bytes = downloaded_bytes;
        if total_bytes.is_some() {
            self.snapshot.total_bytes = total_bytes;
        }
        self.snapshot.clone()
    }

    fn mark_installing(&mut self, downloaded_bytes: u64) -> UpdaterSnapshot {
        self.snapshot.status = UpdaterStatus::Installing;
        self.snapshot.downloaded_bytes = downloaded_bytes;
        if self.snapshot.total_bytes.is_none() && downloaded_bytes > 0 {
            self.snapshot.total_bytes = Some(downloaded_bytes);
        }
        self.snapshot.clone()
    }

    fn fail_install(&mut self, err: String) -> UpdaterSnapshot {
        self.in_flight = None;
        self.snapshot.status = UpdaterStatus::Error;
        self.snapshot.downloaded_bytes = 0;
        self.snapshot.total_bytes = None;
        self.snapshot.error = Some(err);
        #[cfg(desktop)]
        {
            self.pending_update = None;
        }
        self.snapshot.clone()
    }

    fn complete_install(&mut self) -> UpdaterSnapshot {
        self.in_flight = None;
        self.snapshot.error = None;
        #[cfg(desktop)]
        {
            self.pending_update = None;
        }
        self.snapshot.clone()
    }
}

pub struct UpdaterState {
    inner: Mutex<UpdaterInner>,
}

impl UpdaterState {
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(UpdaterInner::new(env!("CARGO_PKG_VERSION").to_string())),
        }
    }

    pub fn snapshot(&self) -> UpdaterSnapshot {
        self.inner.lock().unwrap().snapshot.clone()
    }
}

impl Default for UpdaterState {
    fn default() -> Self {
        Self::new()
    }
}

/// Returns `true` when the `"updater"` plugin config object has a non-empty `pubkey`.
pub fn pubkey_configured_from_plugin_value(updater_cfg: Option<&Value>) -> bool {
    updater_cfg
        .and_then(|v| v.get("pubkey"))
        .and_then(Value::as_str)
        .is_some_and(|s| !s.trim().is_empty())
}

pub fn is_updater_configured(app: &AppHandle) -> bool {
    pubkey_configured_from_plugin_value(app.config().plugins.0.get("updater"))
}

fn unix_epoch_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

#[cfg(desktop)]
fn extract_release_date(update: &tauri_plugin_updater::Update) -> Option<String> {
    update
        .raw_json
        .get("pub_date")
        .and_then(Value::as_str)
        .map(|s| s.to_string())
        .or_else(|| update.date.map(|d| d.to_string()))
}

fn emit_status(app: &AppHandle, snapshot: &UpdaterSnapshot) {
    let _ = app.emit(UPDATER_EVENT, snapshot);
}

#[cfg(desktop)]
pub fn init_and_spawn(app: &AppHandle, plugin_ready: bool) {
    use tauri::Manager;
    let configured = is_updater_configured(app);
    if let Some(state) = app.try_state::<UpdaterState>() {
        state.inner.lock().unwrap().init(configured, plugin_ready);
    }

    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(INITIAL_CHECK_DELAY).await;
        let mut ticker = tokio::time::interval(HOURLY_CHECK_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        loop {
            ticker.tick().await;
            let _ = run_check(&app_handle, false).await;
        }
    });
}

#[cfg(not(desktop))]
pub fn init_unconfigured(app: &AppHandle) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<UpdaterState>() {
        state.inner.lock().unwrap().init(false, false);
    }
}

async fn run_check(app: &AppHandle, emit_when_unchanged_unconfigured: bool) -> UpdaterSnapshot {
    use tauri::Manager;
    let Some(state) = app.try_state::<UpdaterState>() else {
        return UpdaterSnapshot::new(env!("CARGO_PKG_VERSION").to_string(), false);
    };

    let configured = is_updater_configured(app);
    match state.inner.lock().unwrap().try_begin_check(configured) {
        BeginCheck::Unconfigured { snapshot, changed } => {
            if changed || emit_when_unchanged_unconfigured {
                emit_status(app, &snapshot);
            }
            return snapshot;
        }
        BeginCheck::AlreadyInFlight(snapshot) => {
            return snapshot;
        }
        BeginCheck::PluginUnavailable(snapshot) => {
            emit_status(app, &snapshot);
            return snapshot;
        }
        BeginCheck::Proceed => {}
    }

    emit_status(app, &state.snapshot());

    #[cfg(desktop)]
    {
        let check_res = match app.updater() {
            Ok(updater) => updater.check().await.map_err(|e| e.to_string()),
            Err(e) => Err(e.to_string()),
        };
        let checked_at = unix_epoch_ms();
        let snapshot = {
            let mut inner = state.inner.lock().unwrap();
            match check_res {
                Ok(Some(update)) => {
                    let version = update.version.clone();
                    let notes = update.body.clone();
                    let date = extract_release_date(&update);
                    inner.pending_update = Some(update);
                    inner.finish_check_available_fields(version, notes, date, checked_at)
                }
                Ok(None) => inner.finish_check_up_to_date(checked_at),
                Err(err) => inner.finish_check_error(err, checked_at),
            }
        };
        emit_status(app, &snapshot);
        snapshot
    }

    #[cfg(not(desktop))]
    {
        let checked_at = unix_epoch_ms();
        let snapshot = state
            .inner
            .lock()
            .unwrap()
            .finish_check_error("updates are only supported on desktop".to_string(), checked_at);
        emit_status(app, &snapshot);
        snapshot
    }
}

#[tauri::command]
pub fn updater_get_state(state: State<'_, UpdaterState>) -> UpdaterSnapshot {
    state.snapshot()
}

#[tauri::command]
pub async fn updater_check(app: AppHandle) -> UpdaterSnapshot {
    run_check(&app, true).await
}

#[tauri::command]
pub async fn updater_install_and_restart(
    app: AppHandle,
    state: State<'_, UpdaterState>,
) -> Result<UpdaterSnapshot, String> {
    let configured = is_updater_configured(&app);
    let begin = state.inner.lock().unwrap().try_begin_install(configured);

    #[cfg(not(desktop))]
    {
        let _ = begin;
        return Err("updates are only supported on desktop".to_string());
    }

    #[cfg(desktop)]
    {
        let update = match begin {
            BeginInstall::Unconfigured(snapshot) => {
                emit_status(&app, &snapshot);
                return Err("updater is not configured (missing pubkey)".to_string());
            }
            BeginInstall::AlreadyInFlight => {
                return Err("an update operation is already in progress".to_string());
            }
            BeginInstall::PluginUnavailable(snapshot) => {
                emit_status(&app, &snapshot);
                return Err(snapshot
                    .error
                    .unwrap_or_else(|| "updater plugin not initialized".to_string()));
            }
            BeginInstall::UsePending { update, snapshot } => {
                emit_status(&app, &snapshot);
                *update
            }
            BeginInstall::NeedRecheck(snapshot) => {
                emit_status(&app, &snapshot);
                let check_res = match app.updater() {
                    Ok(updater) => updater.check().await.map_err(|e| e.to_string()),
                    Err(e) => Err(e.to_string()),
                };
                let checked_at = unix_epoch_ms();
                match check_res {
                    Ok(Some(found)) => {
                        let snap = {
                            let mut inner = state.inner.lock().unwrap();
                            inner.start_download_after_recheck(
                                found.version.clone(),
                                found.body.clone(),
                                extract_release_date(&found),
                                checked_at,
                            )
                        };
                        emit_status(&app, &snap);
                        found
                    }
                    Ok(None) => {
                        let snap = state.inner.lock().unwrap().finish_check_up_to_date(checked_at);
                        emit_status(&app, &snap);
                        return Ok(snap);
                    }
                    Err(err) => {
                        let snap = state
                            .inner
                            .lock()
                            .unwrap()
                            .finish_check_error(err.clone(), checked_at);
                        emit_status(&app, &snap);
                        return Err(err);
                    }
                }
            }
        };

        let downloaded_counter = std::sync::atomic::AtomicU64::new(0);
        let downloaded_ref = &downloaded_counter;
        let mut last_emit: Option<Instant> = None;

        let install_res = update
            .download_and_install(
                |chunk_len, content_length| {
                    let downloaded = downloaded_ref
                        .fetch_add(chunk_len as u64, std::sync::atomic::Ordering::Relaxed)
                        .saturating_add(chunk_len as u64);
                    let should_emit = last_emit
                        .is_none_or(|t| t.elapsed() >= PROGRESS_EMIT_INTERVAL)
                        || content_length.is_some_and(|total| downloaded >= total);
                    if should_emit {
                        last_emit = Some(Instant::now());
                        let snap = state
                            .inner
                            .lock()
                            .unwrap()
                            .update_download_progress(downloaded, content_length);
                        emit_status(&app, &snap);
                    }
                },
                || {
                    let downloaded = downloaded_ref.load(std::sync::atomic::Ordering::Relaxed);
                    let snap = state
                        .inner
                        .lock()
                        .unwrap()
                        .mark_installing(downloaded);
                    emit_status(&app, &snap);
                },
            )
            .await;

        match install_res {
            Ok(()) => {
                let _snap = state.inner.lock().unwrap().complete_install();
                app.restart();
            }
            Err(err) => {
                let msg = err.to_string();
                let snap = state.inner.lock().unwrap().fail_install(msg.clone());
                emit_status(&app, &snap);
                Err(msg)
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn pubkey_detection_handles_missing_blank_and_valid_values() {
        assert!(!pubkey_configured_from_plugin_value(None));
        assert!(!pubkey_configured_from_plugin_value(Some(&json!({}))));
        assert!(!pubkey_configured_from_plugin_value(Some(&json!({ "pubkey": "" }))));
        assert!(!pubkey_configured_from_plugin_value(Some(&json!({ "pubkey": "  \n\t " }))));
        assert!(!pubkey_configured_from_plugin_value(Some(&json!({ "pubkey": 123 }))));
        assert!(pubkey_configured_from_plugin_value(Some(&json!({
            "endpoints": ["https://github.com/Maguro-Tsukiji/aurqis-release/releases/latest/download/latest.json"],
            "pubkey": "dW50cnVzdGVkIGNvbW1lbnQ6IG1pbmlzaWduIHB1YmxpYyBrZXk="
        }))));
    }

    #[test]
    fn snapshot_serializes_with_expected_camel_case_and_status_strings() {
        let cases = [
            (UpdaterStatus::Idle, "idle"),
            (UpdaterStatus::Checking, "checking"),
            (UpdaterStatus::UpToDate, "up-to-date"),
            (UpdaterStatus::Available, "available"),
            (UpdaterStatus::Downloading, "downloading"),
            (UpdaterStatus::Installing, "installing"),
            (UpdaterStatus::Unconfigured, "unconfigured"),
            (UpdaterStatus::Error, "error"),
        ];

        for (status, expected) in cases {
            let snap = UpdaterSnapshot {
                current_version: "0.1.0".to_string(),
                configured: status != UpdaterStatus::Unconfigured,
                status,
                available_version: Some("0.2.0".to_string()),
                release_notes: Some("Bug fixes".to_string()),
                release_date: Some("2026-11-26T00:00:00Z".to_string()),
                last_checked_at: Some(1_764_115_200_000),
                downloaded_bytes: 512,
                total_bytes: Some(1024),
                error: None,
            };
            let v = serde_json::to_value(&snap).expect("serialize snapshot");
            assert_eq!(v["currentVersion"], "0.1.0");
            assert_eq!(v["configured"], status != UpdaterStatus::Unconfigured);
            assert_eq!(v["status"], expected);
            assert_eq!(v["availableVersion"], "0.2.0");
            assert_eq!(v["releaseNotes"], "Bug fixes");
            assert_eq!(v["releaseDate"], "2026-11-26T00:00:00Z");
            assert_eq!(v["lastCheckedAt"], 1_764_115_200_000u64);
            assert_eq!(v["downloadedBytes"], 512);
            assert_eq!(v["totalBytes"], 1024);
            assert!(v.get("error").is_some());
        }
    }

    #[test]
    fn check_and_install_guards_prevent_overlapping_operations_and_recover_from_errors() {
        let mut inner = UpdaterInner::new("0.1.0".to_string());
        inner.init(false, true);
        assert_eq!(inner.snapshot.status, UpdaterStatus::Unconfigured);
        assert!(!inner.snapshot.configured);

        // Unconfigured check returns Unconfigured cleanly without entering in_flight.
        match inner.try_begin_check(false) {
            BeginCheck::Unconfigured { snapshot, changed } => {
                assert_eq!(snapshot.status, UpdaterStatus::Unconfigured);
                assert!(!changed);
            }
            other => panic!("expected Unconfigured, got {other:?}"),
        }
        assert!(inner.in_flight.is_none());

        // Transition to configured.
        inner.init(true, true);
        assert_eq!(inner.snapshot.status, UpdaterStatus::Idle);
        assert!(inner.snapshot.configured);

        // First check acquires in-flight guard; concurrent check or install is blocked.
        assert!(matches!(inner.try_begin_check(true), BeginCheck::Proceed));
        assert_eq!(inner.snapshot.status, UpdaterStatus::Checking);
        match inner.try_begin_check(true) {
            BeginCheck::AlreadyInFlight(snap) => assert_eq!(snap.status, UpdaterStatus::Checking),
            other => panic!("expected AlreadyInFlight, got {other:?}"),
        }
        assert!(matches!(inner.try_begin_install(true), BeginInstall::AlreadyInFlight));

        // Finish check with an available update.
        let avail = inner.finish_check_available_fields(
            "0.2.0".to_string(),
            Some("New release".to_string()),
            Some("2026-11-26T12:00:00Z".to_string()),
            1000,
        );
        assert_eq!(avail.status, UpdaterStatus::Available);
        assert_eq!(avail.available_version.as_deref(), Some("0.2.0"));
        assert!(inner.in_flight.is_none());

        // Begin install with no cached Update transitions to NeedRecheck and locks in_flight.
        assert!(matches!(inner.try_begin_install(true), BeginInstall::NeedRecheck(_)));
        assert!(matches!(inner.try_begin_check(true), BeginCheck::AlreadyInFlight(_)));
        assert!(matches!(inner.try_begin_install(true), BeginInstall::AlreadyInFlight));

        // Progress -> Installing -> Error restores non-stuck state so retries work.
        let dl = inner.update_download_progress(256, Some(1024));
        assert_eq!(dl.status, UpdaterStatus::Downloading);
        assert_eq!(dl.downloaded_bytes, 256);
        assert_eq!(dl.total_bytes, Some(1024));

        let inst = inner.mark_installing(1024);
        assert_eq!(inst.status, UpdaterStatus::Installing);
        assert_eq!(inst.downloaded_bytes, 1024);
        assert_eq!(inst.total_bytes, Some(1024));

        let err = inner.fail_install("signature verification failed".to_string());
        assert_eq!(err.status, UpdaterStatus::Error);
        assert_eq!(err.error.as_deref(), Some("signature verification failed"));
        assert_eq!(err.downloaded_bytes, 0);
        assert_eq!(err.total_bytes, None);
        assert!(inner.in_flight.is_none());

        // Subsequent check can proceed cleanly after failure.
        assert!(matches!(inner.try_begin_check(true), BeginCheck::Proceed));
        let up_to_date = inner.finish_check_up_to_date(2000);
        assert_eq!(up_to_date.status, UpdaterStatus::UpToDate);
        assert_eq!(up_to_date.available_version, None);
        assert_eq!(up_to_date.last_checked_at, Some(2000));
    }
}
