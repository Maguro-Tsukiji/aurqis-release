"""Opt-in visible desktop launcher; never reads or provisions credentials."""
import argparse
import csv
import io
import json
import os
from pathlib import Path
import subprocess
import sys

from device_binding import load_binding


class DesktopLaunchError(ValueError):
    pass


def assert_desktop_stopped(run=subprocess.run):
    system_root = os.environ.get('SystemRoot')
    if not system_root or not Path(system_root).is_absolute():
        raise DesktopLaunchError('Cannot verify desktop process state')
    tasklist = Path(system_root) / 'System32' / 'tasklist.exe'
    result = run([str(tasklist), '/FO', 'CSV', '/NH'], capture_output=True,
                 text=True, errors='replace', timeout=15, check=False)
    if result.returncode != 0:
        raise DesktopLaunchError('Cannot verify desktop process state')
    rows = list(csv.reader(io.StringIO(result.stdout)))
    if not rows or any(len(row) != 5 or not row[1].isdigit() for row in rows):
        raise DesktopLaunchError('Cannot verify desktop process state')
    if any(row[0].casefold() == 'aurqis2.exe' for row in rows):
        raise DesktopLaunchError('AURQIS2 is already running; leave its current work intact')


def launch_configuration(exe, binding, state, inherited=None):
    exe, binding, state = Path(exe), Path(binding), Path(state)
    if not exe.is_absolute() or exe.suffix.casefold() != '.exe' or not exe.is_file():
        raise DesktopLaunchError('An existing absolute desktop .exe path is required')
    if not binding.is_absolute() or not state.is_absolute() or not state.is_dir():
        raise DesktopLaunchError('Existing absolute binding and state paths are required')
    exe, binding, state = exe.resolve(strict=True), binding.resolve(strict=True), state.resolve(strict=True)
    checked = load_binding(binding)
    inherited = os.environ if inherited is None else inherited
    local_app = inherited.get('LOCALAPPDATA')
    if not local_app or not Path(local_app).is_absolute():
        raise DesktopLaunchError('LOCALAPPDATA is required')
    if state == (Path(local_app) / 'aurqis2' / 'adapters' / 'dot').resolve():
        raise DesktopLaunchError('Legacy state cannot be adopted')
    marker = state / 'local-launch-owner.json'
    expected = {'version': 1, 'bindingPath': str(binding), 'sourceDeviceId': checked['sourceDeviceId']}
    if marker.exists():
        if json.loads(marker.read_text(encoding='utf-8-sig')) != expected:
            raise DesktopLaunchError('State belongs to another binding')
    elif (state / 'state.json').exists():
        raise DesktopLaunchError('Unmarked existing state cannot be adopted')
    env = {k: v for k, v in inherited.items()
           if not k.upper().startswith(('AURQIS2_DOT_', 'DOT_'))}
    env.update(AURQIS2_DOT_LOCAL_BINDING=str(binding), AURQIS2_DOT_STATE_DIR=str(state))
    return [str(exe)], env


def launch(exe, binding, state, dry_run=False, run=subprocess.run, popen=subprocess.Popen):
    command, env = launch_configuration(exe, binding, state)
    assert_desktop_stopped(run)
    if dry_run:
        return None
    # No shell or hidden-window flags: this is the owner's explicit UI launcher.
    return popen(command, cwd=str(Path(__file__).resolve().parents[2]), env=env, shell=False)


def main(argv=None):
    local = os.environ.get('LOCALAPPDATA')
    base = Path(local) / 'aurqis2' / 'adapters' / 'dot-local' if local else None
    parser = argparse.ArgumentParser(description='Start AURQIS2 in local Dot mode only when it is not already running')
    parser.add_argument('--exe', required=True)
    parser.add_argument('--binding', default=str(base / 'binding.json') if base else None)
    parser.add_argument('--state', default=str(base) if base else None)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args(argv)
    try:
        if os.name != 'nt' or not args.binding or not args.state:
            raise DesktopLaunchError('Windows and existing local configuration are required')
        launch(args.exe, args.binding, args.state, args.dry_run)
        print('Preflight passed; desktop not started.' if args.dry_run else 'Desktop launch requested; readiness is not yet verified.')
        return 0
    except Exception:
        print('Desktop not started: check the executable, binding, dedicated state and running AURQIS2 processes. No credentials were read.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
