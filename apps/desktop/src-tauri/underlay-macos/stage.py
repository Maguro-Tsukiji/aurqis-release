"""Stage the verified SDK and matching page-title companion for linking and bundling."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile


def verify(path, expected):
    digest = hashlib.sha256()
    with path.open("rb") as file:
        for block in iter(lambda: file.read(1 << 20), b""):
            digest.update(block)
    if digest.hexdigest() != expected:
        raise SystemExit(f"SHA-256 mismatch for {path}")


here = Path(__file__).resolve().parent
src_tauri = here.parent
name = "aurqis-underlay-macos-arm64"
archive = Path(os.environ.get("AURQIS_MAC_UNDERLAY_ZIP", src_tauri.parent / "vendor" / f"{name}-1.0.0.zip"))
if not archive.is_file():
    raise SystemExit(f"Place the internal macOS module at {archive} or set AURQIS_MAC_UNDERLAY_ZIP")
verify(archive, "64e6143d27370106cb8d293d7c5cc4ab87abec927f61918cfad2b270fff6d729")
companion = here / "title-sdk/title-v1.tar.gz"
companion_sha = "46152f361bde4298358330b46066414463d1ff5e7c74e830dcdc226b008e5ae8"
verify(companion, companion_sha)

cache = src_tauri / "target" / f"underlay-1.0.0-title-{companion_sha[:12]}"
dest = cache / name
files = json.loads((src_tauri / "tauri.underlay-macos.conf.json").read_text())["bundle"]["macOS"]["files"]
if (src_tauri / files["Helpers/Sidecar.app"] != dest / "runtime/Sidecar.app" or
    src_tauri / files["Resources/licenses/cef"] != dest / "licenses/cef"):
    raise SystemExit(f"Update the macOS bundler paths to match {cache.name}")
cache.mkdir(parents=True, exist_ok=True)
required_paths = (
    "manifest.json",
    "include/CEFPane.h",
    "lib/libCEFPane.a",
    "runtime/Sidecar.app/Contents/MacOS/Sidecar",
    "licenses/cef",
)
if not all((dest / rel).exists() for rel in required_paths):
    if dest.exists():
        shutil.rmtree(dest)
    with tempfile.TemporaryDirectory(dir=cache) as staging:
        subprocess.run(["/usr/bin/ditto", "-x", "-k", archive, staging], check=True)
        sdk = Path(staging) / name
        manifest = json.loads((sdk / "manifest.json").read_text())
        if (manifest["version"], manifest["hostProtocolVersion"], manifest["architecture"],
            manifest["macOSDeploymentTarget"]) != ("1.0.0", 1, "arm64", "14.0"):
            raise SystemExit("Unexpected internal macOS module manifest")

        app = sdk / "runtime/Sidecar.app"
        with tarfile.open(companion, "r:gz") as bundle:
            for filename, path in (("Sidecar", app / "Contents/MacOS/Sidecar"), ("libCEFPane.a", sdk / "lib/libCEFPane.a")):
                path.write_bytes(bundle.extractfile(filename).read())
        subprocess.run(["/usr/bin/codesign", "--force", "--sign", "-", app], check=True)
        subprocess.run(["/usr/bin/codesign", "--verify", "--strict", "--deep", app], check=True)
        try:
            sdk.rename(dest)
        except OSError:
            if not all((dest / rel).exists() for rel in required_paths):
                raise
print(dest)
