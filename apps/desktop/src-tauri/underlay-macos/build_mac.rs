use std::{
    env,
    path::Path,
    process::{Command, Stdio},
};

pub fn build() {
    if env::var_os("CARGO_FEATURE_MAC_UNDERLAY").is_none()
        || env::var("TARGET").as_deref() != Ok("aarch64-apple-darwin")
    {
        return;
    }
    println!("cargo:rerun-if-env-changed=MACOSX_DEPLOYMENT_TARGET");
    let target = env::var("MACOSX_DEPLOYMENT_TARGET").unwrap_or_default();
    if target
        .split('.')
        .next()
        .and_then(|n| n.parse::<u32>().ok())
        .unwrap_or(0)
        < 14
    {
        panic!("mac-underlay requires an arm64 macOS 14+ deployment target. Use tauri.underlay-macos.conf.json");
    }
    println!("cargo:rustc-cfg=aurqis_mac_underlay");
    println!("cargo:rerun-if-env-changed=AURQIS_MAC_UNDERLAY_ZIP");
    let archive = env::var("AURQIS_MAC_UNDERLAY_ZIP")
        .unwrap_or_else(|_| "../vendor/aurqis-underlay-macos-arm64-1.0.0.zip".into());
    println!("cargo:rerun-if-changed={archive}");
    println!("cargo:rerun-if-changed=underlay-macos/stage.py");
    println!("cargo:rerun-if-changed=underlay-macos/title-sdk/title-v1.tar.gz");
    println!("cargo:rerun-if-changed=tauri.underlay-macos.conf.json");
    let result = Command::new("python3")
        .arg("underlay-macos/stage.py")
        .stderr(Stdio::inherit())
        .output()
        .expect("run the macOS module extraction");
    assert!(
        result.status.success(),
        "cannot prepare the macOS underlay module"
    );
    let staged = String::from_utf8(result.stdout).expect("path to the macOS underlay SDK");
    let sdk = Path::new(staged.trim());
    println!("cargo:rerun-if-changed=underlay-macos/host.m");
    cc::Build::new()
        .file("underlay-macos/host.m")
        .include(sdk.join("include"))
        .flag("-fobjc-arc")
        .compile("aurqis_mac_underlay_host");
    println!(
        "cargo:rustc-link-search=native={}",
        sdk.join("lib").display()
    );
    println!("cargo:rustc-link-lib=static=CEFPane");
    for framework in ["AppKit", "WebKit", "QuartzCore", "IOSurface", "CoreImage", "CoreGraphics"] {
        println!("cargo:rustc-link-lib=framework={framework}");
    }
    println!(
        "cargo:rustc-env=AURQIS_DEV_SIDECAR={}",
        sdk.join("runtime/Sidecar.app/Contents/MacOS/Sidecar")
            .display()
    );
}
