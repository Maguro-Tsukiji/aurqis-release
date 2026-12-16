use std::{env, path::PathBuf, process::Command};

pub fn build() {
    assert_eq!(
        env::var("TARGET").as_deref(),
        Ok("x86_64-pc-windows-msvc"),
        "windows-underlay requires Windows x64 MSVC"
    );
    println!("cargo:rerun-if-env-changed=AURQIS_WINDOWS_UNDERLAY_ZIP");
    let archive = env::var("AURQIS_WINDOWS_UNDERLAY_ZIP")
        .unwrap_or_else(|_| "../vendor/aurqis-underlay-windows-x64-1.0.0.zip".into());
    println!("cargo:rerun-if-changed={archive}");
    for file in [
        "../vendor/aurqis-underlay-pane-1.0.0.tgz",
        "../src/underlay-windows",
        "underlay-windows/stage.mjs",
        "underlay-windows/host.cpp",
        "underlay-windows/cef_title.h",
        "underlay-windows/cef_devtools.h",
        "../vendor/cef-150.0.25-windows-headers.tar.gz",
    ] {
        println!("cargo:rerun-if-changed={file}");
    }
    let output = Command::new("node")
        .arg("underlay-windows/stage.mjs")
        .arg(archive)
        .output()
        .expect("run Windows module staging with Node");
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let sdk = PathBuf::from(String::from_utf8(output.stdout).expect("module path"));
    cc::Build::new()
        .cpp(true)
        .std("c++17")
        .static_crt(false)
        .flag("/EHsc")
        .define("NOMINMAX", None)
        .define("_WIN32_WINNT", "0x0A00")
        .include(sdk.join("include"))
        .include(sdk.join("title-headers"))
        .file("underlay-windows/host.cpp")
        .compile("aurqis_windows_host");
    println!(
        "cargo:rustc-link-search=native={}",
        sdk.join("lib").display()
    );
    println!("cargo:rustc-link-lib=static=aurqis-underlay");
    println!("cargo:rustc-link-lib=libcef");
    println!("cargo:rustc-link-lib=static=WebView2LoaderStatic");
    for lib in [
        "d3d11", "dxgi", "dcomp", "ole32", "oleaut32", "uuid", "user32", "gdi32", "advapi32",
        "shell32", "version", "winmm", "imm32", "comctl32",
    ] {
        println!("cargo:rustc-link-lib={lib}");
    }
}
