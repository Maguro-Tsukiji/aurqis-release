"""AURQIS2 OpenCode adapter — process-type entry point (stdio JSON-RPC 2.0, one JSON message per line).

Wire conventions: host->adapter requests use the spec method names; adapter->host events are
id-less notifications with method "event" and the event object as params; sync errors carry the
errorKind in error.data (codes -32000 adapter error, -32601 unknown method, -32602 invalid params);
every message has protocolVersion "1" at the envelope top level.

Usage: python main.py [--state-dir DIR] [--cli PATH] [--approval-timeout-sec N]
Only JSON-RPC goes to stdout. stderr carries diagnostics: an unexpected error is logged
there with its full traceback, and the error reply itself carries the exception type and
message so the host UI shows the real cause instead of a bare "internal error".
"""
from __future__ import annotations

import argparse
import concurrent.futures
import json
import os
from pathlib import Path
import sys
import threading
import traceback

sys.path.insert(0, str(Path(__file__).resolve().parent))
from core import AcpAgent, AdapterError, OpencodeAdapter, DEFAULT_APPROVAL_TIMEOUT_SEC, PROTOCOL_VERSION  # noqa: E402
from cli_locate import resolve_cli  # noqa: E402


def default_state_dir(agent_id='opencode'):
    base = os.environ.get('LOCALAPPDATA') or str(Path.home() / '.local' / 'state')
    return str(Path(base) / 'aurqis2' / 'adapters' / agent_id)


def main():
    parser = argparse.ArgumentParser(add_help=True)
    parser.add_argument('--state-dir', default=None)
    # Another ACP agent instead of OpenCode (see AcpAgent in core.py).
    parser.add_argument('--agent-id', default='opencode')
    parser.add_argument('--agent-name', default='OpenCode')
    parser.add_argument('--acp-args', default='["acp"]', help='JSON list: arguments that start the ACP server')
    parser.add_argument('--cli', default=os.environ.get('AURQIS2_OPENCODE_CLI') or 'opencode')
    parser.add_argument('--approval-timeout-sec', type=float, default=DEFAULT_APPROVAL_TIMEOUT_SEC)
    options = parser.parse_args()
    agent = AcpAgent(options.agent_id, options.agent_name, json.loads(options.acp_args))
    state_dir = options.state_dir or (os.environ.get('AURQIS2_OPENCODE_STATE_DIR') if agent.is_opencode else None) \
        or default_state_dir(agent.id)

    stdout = sys.stdout
    stdout.reconfigure(encoding='utf-8', newline='\n')
    sys.stdin.reconfigure(encoding='utf-8')
    write_lock = threading.Lock()

    def send(message):
        data = json.dumps({'jsonrpc': '2.0', 'protocolVersion': PROTOCOL_VERSION, **message}, ensure_ascii=False)
        with write_lock:
            stdout.write(data + '\n')
            stdout.flush()

    adapter = OpencodeAdapter(state_dir, agent=agent, cli=resolve_cli(options.cli),
                              approval_timeout_sec=options.approval_timeout_sec,
                              emit=lambda event: send({'method': 'event', 'params': event}))

    # Fetch the model list (one throwaway ACP session/new) in the
    # background so describe and the host's /model picker have it.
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
        except Exception as error:
            # Unexpected failure: the full traceback goes to stderr
            # (the host saves it to the adapter log) and the exception
            # itself becomes the reply message, so the UI shows the
            # real cause instead of a bare 'internal error'.
            traceback.print_exc(file=sys.stderr)
            detail = f'{type(error).__name__}: {error}'.strip()
            if len(detail) > 300:
                detail = detail[:297] + '...'
            error_reply(identifier, -32603, detail or 'internal error', 'unknown')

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

    # Host went away: release the ACP processes. Sessions stay
    # resumable (the mapping is on disk; OpenCode keeps the sessions).
    control_pool.shutdown(wait=False, cancel_futures=True)
    pool.shutdown(wait=False, cancel_futures=True)
    adapter.shutdown()


if __name__ == '__main__':
    main()
