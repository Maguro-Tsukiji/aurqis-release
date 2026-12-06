"""AURQIS2 API-key adapter — process-type entry point (stdio
JSON-RPC 2.0, one JSON message per line). Shared by the API-key
adapters; the provider specifics live in core.py.

Wire conventions: host->adapter requests use the spec §4 method
names; adapter->host events are id-less notifications with method
"event" and the §6 event object as params; every message carries
protocolVersion "1" at the envelope top level.

Usage: python main.py [--state-dir DIR]
Only JSON-RPC goes to stdout. stderr carries short diagnostics
without message text or credentials.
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
from core import Adapter, AdapterError, ADAPTER_ID, PROTOCOL_VERSION  # noqa: E402


def default_state_dir():
    base = os.environ.get('LOCALAPPDATA') or str(Path.home() / '.local' / 'state')
    return str(Path(base) / 'aurqis2' / 'adapters' / ADAPTER_ID)


def main():
    parser = argparse.ArgumentParser(add_help=True)
    env_name = 'AURQIS2_' + ADAPTER_ID.upper().replace('-', '_') + '_STATE_DIR'
    parser.add_argument('--state-dir', default=os.environ.get(env_name) or default_state_dir())
    options = parser.parse_args()

    stdout = sys.stdout
    stdout.reconfigure(encoding='utf-8', newline='\n')
    sys.stdin.reconfigure(encoding='utf-8')
    write_lock = threading.Lock()

    def send(message):
        data = json.dumps({'jsonrpc': '2.0', 'protocolVersion': PROTOCOL_VERSION, **message},
                          ensure_ascii=False)
        with write_lock:
            stdout.write(data + '\n')
            stdout.flush()

    adapter = Adapter(options.state_dir,
                      emit=lambda event: send({'method': 'event', 'params': event}))

    # Warm the model list in the background so describe and the
    # host's /model picker have the live list early.
    def _warm_models():
        try:
            adapter.list_models()
        except Exception:
            pass
    threading.Thread(target=_warm_models, daemon=True).start()
    pool = concurrent.futures.ThreadPoolExecutor(max_workers=16)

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
            sys.stderr.write(f'[{ADAPTER_ID}-adapter] internal error: {type(error).__name__}\n')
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
        pool.submit(handle, message)

    pool.shutdown(wait=False, cancel_futures=True)
    adapter.shutdown()


if __name__ == '__main__':
    main()
