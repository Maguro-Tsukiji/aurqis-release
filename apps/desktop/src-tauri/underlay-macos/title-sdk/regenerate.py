"""Build the two arm64 title companions from the pinned internal SDK sources."""
import argparse
import gzip
import hashlib
import os
from pathlib import Path
import platform
import shutil
import subprocess
import tarfile
import tempfile

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument("underlay_source", type=Path, help="aurqis-underlay-test checkout with macos/.build/cef-sdk prepared")
parser.add_argument("--output", type=Path, default=Path(__file__).with_name("title-v1.tar.gz"))
args = parser.parse_args()
here = Path(__file__).resolve().parent
source = args.underlay_source.resolve()
sdk = source / "macos/.build/cef-sdk"
if platform.system() != "Darwin" or platform.machine() != "arm64":
    raise SystemExit("The title companion requires the arm64 Apple toolchain.")
if "158.0.6+g23f1736+chromium-158.0.8127.89" not in (sdk / "include/cef_version.h").read_text():
    raise SystemExit("Unexpected CEF SDK version.")

inputs = {
    "macos/cef/CEFPane.m": "b1ec1cb9427cdfebc63aae41efc814b286c57e6e631175966a4f3fb900fdac8e",
    "macos/cef/CEFPane.h": "0c0e9bfb8de0e2e4b1c11d64ee9d0ac49d6d78a742e5865020c16800a5a3674c",
    "macos/cef/Frame.h": "9be9dccacd558d57833934259ff5c6057533523d9b28e8862553b8160012af19",
    "macos/cef/sidecar.mm": "1fbfc7e0041aea13ed3f4a7efa828f5ba7494dfa1f82f6dc07780ded0dbcb655",
    "macos/cef/EditingInput.h": "22d358006dbf76a1ca3477f53c89973e058deda4a990336506c7883d8bd1f09a",
    "shared/cef_cursor.h": "0b106c4b526ace802c9c1515d6d1583382ac51ec7f58bdae196bcda1274c9ee4",
}

with tempfile.TemporaryDirectory() as scratch:
    work = Path(scratch)

    def run(*cmd):
        subprocess.run(cmd, cwd=work, env={**os.environ, "ZERO_AR_DATE": "1"}, check=True)

    for rel, digest in inputs.items():
        data = (source / rel).read_bytes()
        if hashlib.sha256(data).hexdigest() != digest:
            raise SystemExit(f"Unexpected SDK source: {rel}")
        (work / rel).parent.mkdir(parents=True, exist_ok=True)
        (work / rel).write_bytes(data)
    run("/usr/bin/patch", "-s", "-p1", "-i", here / "title.patch")
    shutil.copyfile(here / "PageTitle.h", work / "macos/cef/PageTitle.h")

    flags = ["xcrun", "clang++", "-std=c++20", "-arch", "arm64", "-mmacosx-version-min=14.0", "-I", sdk]
    objects = []
    for name in ("libcef_dll_dylib.cc", "cef_scoped_library_loader_mac.mm", "cef_scoped_sandbox_context_mac.mm"):
        obj = name + ".o"
        run(*flags, "-DWRAPPING_CEF_SHARED", "-c", sdk / "libcef_dll/wrapper" / name, "-o", obj)
        objects.append(obj)
    run(*flags, "-fobjc-arc", "macos/cef/sidecar.mm", *objects, "-framework", "AppKit", "-framework", "Metal",
        "-framework", "IOSurface", "-framework", "CoreVideo", "-o", "Sidecar")
    run("xcrun", "clang", "-arch", "arm64", "-mmacosx-version-min=14.0", "-fobjc-arc", "-c",
        "macos/cef/CEFPane.m", "-o", "CEFPane.o")
    run("xcrun", "libtool", "-static", "-D", "-o", "libCEFPane.a", "CEFPane.o")

    with args.output.open("wb") as output, gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as gz:
        with tarfile.open(fileobj=gz, mode="w", format=tarfile.USTAR_FORMAT) as bundle:
            for name in ("Sidecar", "libCEFPane.a"):
                info = tarfile.TarInfo(name)
                info.size = (work / name).stat().st_size
                info.mode = 0o755 if name == "Sidecar" else 0o644
                with (work / name).open("rb") as binary:
                    bundle.addfile(info, binary)
print(hashlib.sha256(args.output.read_bytes()).hexdigest(), args.output)
