"""Windows DPAPI launcher. No credential output, shell, listening port or plaintext save."""
import argparse
import ctypes
import json
import os
from pathlib import Path
import re
import runpy
import sys

from device_binding import load_binding

NOTIFY_URL = os.environ.get('AURQIS2_DOT_NOTIFY_URL', '')


def resolve_notify_url(inherited=None, notify_url=None):
    if notify_url is not None:
        return notify_url.strip()
    source = os.environ if inherited is None else inherited
    for k, v in source.items():
        if k.upper() == 'AURQIS2_DOT_NOTIFY_URL' and isinstance(v, str) and v.strip():
            return v.strip()
    return NOTIFY_URL.strip()


class LaunchError(Exception):
    pass


def decrypt_current_user_dpapi(encrypted):
    # ConvertFrom-SecureString without a key stores a hex-encoded CurrentUser DPAPI blob.
    # AES/key-bearing PowerShell formats and malformed data must not be guessed at.
    if not isinstance(encrypted, str) or len(encrypted) > 131072 or len(encrypted) % 2 or not re.fullmatch(r'[0-9a-fA-F]+', encrypted) or not encrypted.lower().startswith('01000000d08c9ddf0115d1118c7a00c04fc297eb'):
        raise LaunchError('Unsupported DPAPI credential encoding')
    if os.name != 'nt':
        raise LaunchError('Windows CurrentUser DPAPI is required')
    from ctypes import wintypes
    class Blob(ctypes.Structure):
        _fields_ = [('size', wintypes.DWORD), ('data', ctypes.POINTER(ctypes.c_ubyte))]
    raw = bytes.fromhex(encrypted)
    buffer = (ctypes.c_ubyte * len(raw)).from_buffer_copy(raw)
    source, target = Blob(len(raw), buffer), Blob()
    crypt = ctypes.WinDLL('crypt32', use_last_error=True)
    kernel = ctypes.WinDLL('kernel32', use_last_error=True)
    crypt.CryptUnprotectData.argtypes = [ctypes.POINTER(Blob), ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, ctypes.c_void_p, wintypes.DWORD, ctypes.POINTER(Blob)]
    crypt.CryptUnprotectData.restype = wintypes.BOOL
    kernel.LocalFree.argtypes = [ctypes.c_void_p]
    kernel.LocalFree.restype = ctypes.c_void_p
    # CRYPTPROTECT_UI_FORBIDDEN. Never prompt or fall back to another account/key.
    if not crypt.CryptUnprotectData(ctypes.byref(source), None, None, None, None, 1, ctypes.byref(target)):
        raise LaunchError('CurrentUser DPAPI decryption failed')
    try:
        if target.size > 32768 or target.size % 2:
            raise LaunchError('Invalid DPAPI plaintext format')
        return ctypes.string_at(target.data, target.size).decode('utf-16-le')
    finally:
        if target.data:
            ctypes.memset(target.data, 0, target.size)
            kernel.LocalFree(target.data)


def load_host_token(credentials_file, decrypt=decrypt_current_user_dpapi):
    with open(credentials_file, encoding='utf-8-sig') as source:
        raw = source.read(262145)
    if len(raw) > 262144:
        raise LaunchError('Credential file too large')
    saved = json.loads(raw)
    if not isinstance(saved, dict) or not isinstance(saved.get('DOT_HOST_TOKEN'), str):
        raise LaunchError('Host credential missing')
    # Never decrypt DOT_MCP_TOKEN or include either encrypted value in diagnostics.
    token = decrypt(saved['DOT_HOST_TOKEN'])
    if not isinstance(token, str) or not token or len(token) > 16384 or any(ord(c) < 33 or ord(c) > 126 for c in token):
        raise LaunchError('Invalid host credential')
    return token


def prepare_state(binding_file, state_dir):
    binding_file, state_dir = Path(binding_file), Path(state_dir)
    if not binding_file.is_absolute() or not state_dir.is_absolute() or not state_dir.is_dir():
        raise LaunchError('Existing absolute binding and dedicated state directory required')
    binding_file, state_dir = binding_file.resolve(strict=True), state_dir.resolve(strict=True)
    binding = load_binding(binding_file)
    local_app_data = os.environ.get('LOCALAPPDATA')
    if not local_app_data:
        raise LaunchError('LOCALAPPDATA is required')
    legacy = (Path(local_app_data) / 'aurqis2' / 'adapters' / 'dot').resolve()
    if state_dir == legacy:
        raise LaunchError('Legacy adapter state cannot be used for local mode')
    marker = state_dir / 'local-launch-owner.json'
    owner = {'version': 1, 'bindingPath': str(binding_file), 'sourceDeviceId': binding['sourceDeviceId']}
    if marker.exists():
        if json.loads(marker.read_text(encoding='utf-8-sig')) != owner:
            raise LaunchError('State belongs to another binding')
    else:
        if (state_dir / 'state.json').exists():
            raise LaunchError('Unmarked existing state cannot be adopted')
        # Exclusive create is intentionally fail-closed on a simultaneous first launch.
        with marker.open('x', encoding='utf-8') as target:
            json.dump(owner, target, ensure_ascii=False)
            target.flush()
            os.fsync(target.fileno())
    return str(binding_file), str(state_dir)


def child_environment(binding, state, token, inherited=None, notify_url=None):
    inherited = os.environ if inherited is None else inherited
    resolved_url = resolve_notify_url(inherited, notify_url)
    env = {k: v for k, v in inherited.items() if not k.upper().startswith('AURQIS2_DOT_') and k.upper() not in ('DOT_HOST_TOKEN', 'DOT_MCP_TOKEN')}
    env.update(AURQIS2_DOT_LOCAL_BINDING=binding, AURQIS2_DOT_STATE_DIR=state,
               AURQIS2_DOT_NOTIFY_TOKEN=token)
    if resolved_url:
        env['AURQIS2_DOT_NOTIFY_URL'] = resolved_url
    return env


def run_adapter(main_file, binding, state, token, notify_url=None):
    # This launcher is already AURQIS2's child Python. Stay in that process so
    # stdio, EOF and host termination never depend on a grandchild or shell.
    env = child_environment(binding, state, token, notify_url=notify_url)
    original_env, original_argv, original_path = dict(os.environ), sys.argv[:], sys.path[:]
    try:
        os.environ.clear(); os.environ.update(env)
        sys.argv = [str(main_file)]
        sys.path.insert(0, str(Path(main_file).parent))
        try:
            runpy.run_path(str(main_file), run_name='__main__')
            return 0
        except SystemExit as result:
            if result.code is None:
                return 0
            if isinstance(result.code, int):
                return result.code
            raise LaunchError('Adapter returned a nonnumeric exit status') from None
    finally:
        os.environ.clear(); os.environ.update(original_env)
        sys.argv, sys.path = original_argv, original_path
        env.pop('AURQIS2_DOT_NOTIFY_TOKEN', None)
        token = None


def main(argv=None):
    parser = argparse.ArgumentParser(description='Launch the local dot adapter using existing CurrentUser DPAPI credentials')
    parser.add_argument('--binding', default=os.environ.get('AURQIS2_DOT_LOCAL_BINDING'))
    parser.add_argument('--state', default=os.environ.get('AURQIS2_DOT_STATE_DIR'))
    args = parser.parse_args(argv)
    try:
        if os.name != 'nt':
            raise LaunchError('Windows required')
        if not args.binding or not args.state:
            raise LaunchError('Local binding and dedicated state are required')
        if 'AURQIS2_DOT_RELAY_URL' in os.environ or 'AURQIS2_DOT_HOST_TOKEN' in os.environ:
            raise LaunchError('Local and remote modes must not be mixed')
        binding, state = prepare_state(args.binding, args.state)
        credential_file = Path(os.environ['LOCALAPPDATA']) / 'aurqis2' / 'adapters' / 'dot-notifications' / 'worker-credentials.dpapi.json'
        token = load_host_token(credential_file)
        try:
            return run_adapter(Path(__file__).with_name('main.py'), binding, state, token)
        finally:
            token = None
    except Exception:
        print('Dot local launcher failed; review binding, dedicated state and CurrentUser DPAPI access. No credential details are printed.', file=sys.stderr)
        return 1


if __name__ == '__main__':
    sys.exit(main())
