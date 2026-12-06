#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

fn main() {
    #[cfg(aurqis_win_underlay)]
    {
        if let Some(code) = aurqis2_lib::underlay_windows::subprocess() {
            std::process::exit(code);
        }
    }
    aurqis2_lib::run();
}
