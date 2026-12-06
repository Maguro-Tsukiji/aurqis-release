#[cfg(target_os = "macos")]
#[path = "underlay-macos/build_mac.rs"]
mod build_mac;

#[cfg(all(windows, feature = "windows-underlay"))]
#[path = "underlay-windows/build_windows.rs"]
mod build_windows;

fn main() {
    println!("cargo:rustc-check-cfg=cfg(aurqis_win_underlay)");
    #[cfg(all(windows, feature = "windows-underlay"))]
    {
        build_windows::build();
        println!("cargo:rustc-cfg=aurqis_win_underlay");
    }
    println!("cargo:rustc-check-cfg=cfg(aurqis_mac_underlay)");
    #[cfg(target_os = "macos")]
    build_mac::build();
    tauri_build::build();
}
