use std::{
    cell::RefCell,
    ffi::{c_char, c_void, CString},
};

use objc2::rc::Retained;
use tauri::{App, AppHandle, Context, Manager, RunEvent, WebviewWindowBuilder, WindowEvent, Wry};

extern "C" {
    fn aurqis_mac_create_config(origin: *const c_char) -> *mut c_void;
    fn aurqis_mac_attach(view: *mut c_void, dev_executable: *const c_char) -> bool;
    fn aurqis_mac_defer_close() -> bool;
    fn aurqis_mac_finish();
}

pub fn defer_main_window(context: &mut Context<Wry>) {
    if let Some(main) = context
        .config_mut()
        .app
        .windows
        .iter_mut()
        .find(|w| w.label == "main")
    {
        main.create = false;
    }
}

pub fn create_main_window(app: &mut App) -> Result<(), Box<dyn std::error::Error>> {
    let config = app
        .config()
        .app
        .windows
        .iter()
        .find(|w| w.label == "main")
        .ok_or("Missing main window configuration")?;
    let origin = if tauri::is_dev() {
        app.config()
            .build
            .dev_url
            .as_ref()
            .map(|u| u.origin().ascii_serialization())
    } else {
        None
    }
    .unwrap_or_else(|| "tauri://localhost".into());
    let origin = CString::new(origin)?;
    // The bridge returns a new (+1) WKWebViewConfiguration on the main thread.
    let web_config =
        unsafe { Retained::from_raw(aurqis_mac_create_config(origin.as_ptr()).cast()) }
            .ok_or("Cannot prepare the main WKWebView")?;
    let window = WebviewWindowBuilder::from_config(app, config)?
        .with_webview_configuration(web_config)
        .build()?;
    let (tx, rx) = std::sync::mpsc::sync_channel(1);
    window.with_webview(move |webview| {
        let dev_exe = if tauri::is_dev() {
            concat!(env!("AURQIS_DEV_SIDECAR"), "\0").as_ptr().cast()
        } else {
            std::ptr::null()
        };
        let _ = tx.send(unsafe { aurqis_mac_attach(webview.inner(), dev_exe) });
    })?;
    if !rx.recv()? {
        return Err("Cannot attach the macOS underlay or find its Sidecar.app".into());
    }
    Ok(())
}

enum PendingClose {
    Window(AppHandle),
    App(AppHandle, i32),
}
thread_local! { static PENDING: RefCell<Option<PendingClose>> = const { RefCell::new(None) }; }

// AppKit schedules this on the main queue after JS received the final pane.closed.
#[no_mangle]
extern "C" fn aurqis_mac_did_drain() {
    let pending = PENDING.with(|p| p.take());
    if pending.is_some() {
        unsafe { aurqis_mac_finish() };
    }
    match pending {
        Some(PendingClose::Window(app)) => {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.close();
            }
        }
        Some(PendingClose::App(app, code)) => app.exit(code),
        None => {}
    }
}

pub fn on_event(app: &AppHandle, event: &RunEvent) {
    match event {
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::CloseRequested { api, .. },
            ..
        } if label == "main" && unsafe { aurqis_mac_defer_close() } => {
            api.prevent_close();
            PENDING.with(|p| {
                p.borrow_mut()
                    .get_or_insert_with(|| PendingClose::Window(app.clone()));
            });
        }
        RunEvent::ExitRequested { api, code, .. } if unsafe { aurqis_mac_defer_close() } => {
            api.prevent_exit();
            PENDING.with(|p| p.replace(Some(PendingClose::App(app.clone(), code.unwrap_or(0)))));
        }
        RunEvent::WindowEvent {
            label,
            event: WindowEvent::Destroyed,
            ..
        } if label == "main" => unsafe { aurqis_mac_finish() },
        RunEvent::Exit => unsafe { aurqis_mac_finish() },
        _ => {}
    }
}
