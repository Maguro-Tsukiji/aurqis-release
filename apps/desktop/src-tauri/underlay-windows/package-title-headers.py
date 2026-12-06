"""Build the CEF header-only archive from its pinned CEF and Chromium sources."""
import argparse
import gzip
import io
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("cef", type=Path, help="CEF source at 326fdac")
    parser.add_argument("chromium", type=Path, help="Chromium source at 150.0.7871.290")
    parser.add_argument("compiler", help="x86_64-w64-mingw32-clang++")
    parser.add_argument("output", type=Path)
    args = parser.parse_args()
    cef = args.cef.resolve()
    chromium = args.chromium.resolve()
    if "refs/tags/150.0.7871.290" not in (cef / "CHROMIUM_BUILD_COMPATIBILITY.txt").read_text():
        parser.error("CEF source does not target Chromium 150.0.7871.290")

    sys.dont_write_bytecode = True
    sys.path.insert(0, str(cef / "tools"))
    import cef_parser
    from make_capi_header import make_capi_header
    from make_config_header import make_config_header
    from make_api_versions_header import make_api_versions_header
    from version_util import read_version_files

    # The upstream generator dates its copyright banner with the current year.
    cef_parser.get_year = lambda: "2026"
    with tempfile.TemporaryDirectory() as temporary:
        root = Path(temporary)
        include = root / "include"
        shutil.copytree(cef / "include", include)
        header = cef_parser.obj_header()
        header.set_root_directory(str(include))
        header.add_directory(str(include), ["cef_api_hash.h", "cef_application_mac.h", "cef_version_info.h"])
        header.add_directory(str(include / "test"))
        header.add_directory(str(include / "views"))
        for name in header.get_file_names():
            out = Path(cef_parser.get_capi_file_name(str(include / "capi" / name)))
            out.parent.mkdir(parents=True, exist_ok=True)
            out.write_bytes(make_capi_header(header, name).encode())
        gn = root / "args.gn"
        gn.write_text('target_cpu="x64"\nozone_platform_x11=false\n')
        (include / "cef_config.h").write_bytes(make_config_header(str(gn)).encode())
        versions, *_ = read_version_files(str(cef / "cef_api_versions.json"),
                                          str(root / "untracked.json"), initialize=True, combine=True)
        (include / "cef_api_versions.h").write_bytes(make_api_versions_header(versions).encode())
        shutil.copyfile(chromium / "net/base/net_error_list.h", include / "base/internal/cef_net_error_list.h")
        shutil.copyfile(cef / "LICENSE.txt", root / "LICENSE.txt")
        shutil.copyfile(chromium / "LICENSE", root / "CHROMIUM-LICENSE.txt")

        deps = subprocess.check_output([args.compiler, "-std=c++17", "-MM", "-I", ".", "-x", "c++",
                                        "include/capi/cef_browser_capi.h"], cwd=root, text=True)
        files = set(deps.replace("\\\n", " ").split(":", 1)[1].split())
        files.update(("LICENSE.txt", "CHROMIUM-LICENSE.txt"))
        with args.output.open("wb") as output, gzip.GzipFile(filename="", mode="wb", fileobj=output, mtime=0) as stream:
            with tarfile.open(fileobj=stream, mode="w|", format=tarfile.USTAR_FORMAT) as archive:
                for name in sorted(files):
                    data = (root / name).read_bytes()
                    info = tarfile.TarInfo(name)
                    info.size = len(data)
                    info.mode = 0o644
                    archive.addfile(info, io.BytesIO(data))


if __name__ == "__main__":
    main()
