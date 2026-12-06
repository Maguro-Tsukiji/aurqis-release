// AppKit handles menu accelerators before the WebView sees a keydown.
use tauri::{
    menu::{Menu, MenuItem, MenuItemKind, PredefinedMenuItem, Submenu},
    AppHandle, Emitter, Manager, Wry,
};

pub fn menu(app: &AppHandle) -> tauri::Result<Menu<Wry>> {
    let menu = Menu::default(app)?;
    let close_text = PredefinedMenuItem::close_window(app, None)?.text()?;
    let close_window = MenuItem::with_id(app, "aurqis.close-window", &close_text, true, None::<&str>)?;
    for item in menu.items()? {
        if let MenuItemKind::Submenu(submenu) = item {
            for (index, item) in submenu.items()?.into_iter().enumerate() {
                if let MenuItemKind::Predefined(old) = item {
                    if old.text()? == close_text {
                        submenu.remove(&old)?;
                        submenu.insert(&close_window, index)?;
                    }
                }
            }
        }
    }
    let tabs = Submenu::new(app, "Tabs", true)?;
    for (id, label, accelerator) in [
        ("new", "New Tab", "Cmd+T"),
        ("close", "Close Tab", "Cmd+W"),
        ("reopen", "Reopen Closed Tab", "Cmd+Shift+T"),
        ("files", "Project Files", "Cmd+P"),
        ("next", "Next Tab", "Ctrl+Tab"),
        ("previous", "Previous Tab", "Ctrl+Shift+Tab"),
        ("expand", "Expand Right Pane", "Cmd+Shift+M"),
        ("toggle", "Toggle Right Pane", "Cmd+Shift+B"),
    ] {
        let item = MenuItem::with_id(app, format!("aurqis.tab.{id}"), label, true, Some(accelerator))?;
        tabs.append(&item)?;
    }
    menu.insert(&tabs, 1)?;
    Ok(menu)
}

pub fn handle(app: &AppHandle, event: tauri::menu::MenuEvent) {
    let id = event.id().as_ref();
    if let Some(action) = id.strip_prefix("aurqis.tab.") {
        let _ = app.emit_to("main", "right-tab-shortcut", action);
    } else if id == "aurqis.close-window" {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.close();
        }
    }
}
