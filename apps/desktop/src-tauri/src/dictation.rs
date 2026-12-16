//! Opens Windows voice typing (Win+H) for the focused text field. Windows owns
//! the microphone, the permission prompt and the recognition language.

use windows_sys::Win32::UI::Input::KeyboardAndMouse::{
    SendInput, INPUT, INPUT_0, INPUT_KEYBOARD, KEYBDINPUT, KEYEVENTF_KEYUP, VK_H, VK_LWIN,
};

fn key(code: u16, up: bool) -> INPUT {
    INPUT {
        r#type: INPUT_KEYBOARD,
        Anonymous: INPUT_0 {
            ki: KEYBDINPUT {
                wVk: code,
                wScan: 0,
                dwFlags: if up { KEYEVENTF_KEYUP } else { 0 },
                time: 0,
                dwExtraInfo: 0,
            },
        },
    }
}

/// The caller focuses the text field first.
#[tauri::command]
pub fn start_dictation(window: tauri::WebviewWindow) -> Result<(), String> {
    if !window.is_focused().map_err(|e| e.to_string())? {
        return Err("The window is not focused".into());
    }
    let keys = [key(VK_LWIN, false), key(VK_H, false), key(VK_H, true), key(VK_LWIN, true)];
    let size = std::mem::size_of::<INPUT>() as i32;
    let sent = unsafe { SendInput(keys.len() as u32, keys.as_ptr(), size) };
    if sent as usize == keys.len() {
        return Ok(());
    }
    // Never leave the Windows key held down after a partial send.
    let release = [key(VK_H, true), key(VK_LWIN, true)];
    unsafe { SendInput(release.len() as u32, release.as_ptr(), size) };
    Err(std::io::Error::last_os_error().to_string())
}
