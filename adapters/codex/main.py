"""AURQIS2 Codex adapter — process-type entry point (stdio JSON-RPC 2.0, one JSON message per line).

Wire conventions (board #641 / #642): host->adapter requests use the spec §4 method names; adapter->host events are
id-less notifications with method "event" and the §6 event object as params; sync errors carry the §7 errorKind in
error.data (codes -32000 adapter error, -32601 unknown method, -32602 invalid params); every message has
protocolVersion "1" at the envelope top level.

Usage: python main.py [--state-dir DIR] [--codex-home DIR] [--cli PATH] [--approval-timeout-sec N]
Only JSON-RPC goes to stdout. stderr carries short diagnostics without message text or credentials.
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import sys
import threading

sys.path.insert(0, str(Path(__file__).resolve().parent))
from core import AdapterError, CodexAdapter, DEFAULT_APPROVAL_TIMEOUT_SEC, PROTOCOL_VERSION  # noqa: E402
from cli_locate import resolve_cli  # noqa: E402


def default_state_dir():
    base = os.environ.get('LOCALAPPDATA') or str(Path.home() / '.local' / 'state')
    return str(Path(base) / 'aurqis2' / 'adapters' / 'codex')


def main():
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument('--state-dir', default=os.environ.get('AURQIS2_CODEX_STATE_DIR') or default_state_dir())
    parser.add_argument('--codex-home', default=None)
    parser.add_argument('--cli', default=os.environ.get('AURQIS2_CODEX_CLI') or 'codex')
    parser.add_argument('--approval-timeout-sec', type=float, default=DEFAULT_APPROVAL_TIMEOUT_SEC)
    options = parser.parse_args()

    stdout = sys.stdout
    stdout.reconfigure(encoding='utf-8', newline='\n')
    sys.stdin.reconfigure(encoding='utf-8')
    write_lock = threading.Lock()

    def send(message):
        data = json.dumps({'jsonrpc': '2.0', 'protocolVersion': PROTOCOL_VERSION, **message}, ensure_ascii=False)
        with write_lock:
            stdout.write(data + '\n')
            stdout.flush()

    adapter = CodexAdapter(options.state_dir, cli=resolve_cli(options.cli), codex_home=options.codex_home,
                           approval_timeout_sec=options.approval_timeout_sec,
                           emit=lambda event: send({'method': 'event', 'params': event}))

    # Fetch the model/effort list at startup and keep it stored, so
    # describe and the host's /model and /effort pickers have it ready.
    def _warm_models():
        try:
            adapter.list_models()
        except Exception:
            pass
    threading.Thread(target=_warm_models, daemon=True).start()
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=16)
    control_pool = concurrent.futures.ThreadPoolExecutor(max_workers=8)
    control_methods = {'session.stop', 'session.interrupt', 'approval.respond', 'session.replay'}

    def error_reply(identifier, code, message, kind):
        send({'id': identifier, 'error': {'code': code, 'message': message, 'data': {'errorKind': kind}}})

    def handle(message):
        identifier = message['id']
        try:
            params = dict(message.get('params') or {})
            params['protocolVersion'] = PROTOCOL_VERSION
            result = adapter.request(message['method'], params)
            send({'id': identifier, 'result': result})
        except AdapterError as error:
            error_reply(identifier, error.rpc_code, error.detail, error.kind)
        except Exception as error:  # never leak details
            sys.stderr.write(f'[codex-adapter] internal error: {type(error).__name__}\n')
            error_reply(identifier, -32603, 'internal error', 'unknown')

    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            message = json.loads(line)
        except ValueError:
            error_reply(None, -32700, 'parse error', 'protocol_error')
            continue
        has_id = isinstance(message, dict) and 'id' in message
        if not isinstance(message, dict) or message.get('jsonrpc') != '2.0' or not isinstance(message.get('method'), str):
            if has_id:
                error_reply(message.get('id'), -32600, 'invalid request', 'protocol_error')
            continue
        if not has_id:
            continue  # the host sends no notifications in v1
        version = message.get('protocolVersion')
        if version != PROTOCOL_VERSION:
            error_reply(message['id'], -32602, 'protocolVersion must be "1"', 'protocol_error')
            continue
        if 'params' in message and not isinstance(message['params'], dict):
            error_reply(message['id'], -32602, 'params must be an object', 'protocol_error')
            continue
        executor = control_pool if message.get('method') in control_methods else pool
        executor.submit(handle, message)

    # Host went away: release the app-server. Sessions stay resumable (state is on disk).
    control_pool.shutdown(wait=False, cancel_futures=True)
    pool.shutdown(wait=False, cancel_futures=True)
    adapter.shutdown()


if __name__ == '__main__':
    main()
