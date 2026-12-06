#!/usr/bin/env python3
"""Error-surface regression test: an unexpected exception inside the
adapter must come back as '<Type>: <message>' (not a bare
'internal error'), with the traceback on stderr. AdapterError
replies must keep their kind and detail.

Usage: test-error-surface.py <adapter_dir>
Against the pre-fix main.py the generic-exception case FAILs
(message is exactly 'internal error').
"""
import json
import subprocess
import sys
import tempfile
import threading
import time
from pathlib import Path

adapter_dir = Path(sys.argv[1])
fake = Path(__file__).parent / 'fake-opencode.py'

proc = subprocess.Popen(
    [sys.executable, str(adapter_dir / 'main.py'),
     '--state-dir', tempfile.mkdtemp(prefix='oc-errsurf-'),
     '--cli', str(fake)],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE,
    stderr=subprocess.PIPE, text=True, encoding='utf-8')

lines = []
lock = threading.Lock()


def reader():
    for line in proc.stdout:
        with lock:
            lines.append(line)


threading.Thread(target=reader, daemon=True).start()
failures = []


def send(rid, method, params):
    msg = {'jsonrpc': '2.0', 'protocolVersion': '1', 'id': rid,
           'method': method, 'params': params}
    proc.stdin.write(json.dumps(msg) + '\n')
    proc.stdin.flush()


def wait_reply(rid, timeout=20):
    end = time.time() + timeout
    while time.time() < end:
        with lock:
            snapshot = list(lines)
        for line in snapshot:
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            if msg.get('id') == rid:
                return msg
        time.sleep(0.05)
    return None


# 1) AdapterError path keeps kind + detail.
send(1, 'session.create', {
    'sessionId': 'errsurf-1', 'cwd': '/nonexistent-dir-xyz', 'role': 'edit',
    'permissionPolicy': {'mode': 'edit', 'approval': 'never', 'exec': 'allow'}})
reply = wait_reply(1)
err = (reply or {}).get('error') or {}
if err.get('data', {}).get('errorKind') != 'not_found' or 'cwd does not exist' not in err.get('message', ''):
    failures.append(f'AdapterError path changed: {err}')

# 2) Generic exception path surfaces the real error.
send(2, 'session.create', {
    'sessionId': 'errsurf-2', 'cwd': tempfile.gettempdir(), 'role': 'edit',
    'permissionPolicy': 'bogus'})
reply = wait_reply(2)
err = (reply or {}).get('error') or {}
message = err.get('message', '')
if err.get('code') != -32603:
    failures.append(f'generic path: code {err.get("code")} != -32603')
if message == 'internal error' or 'AttributeError' not in message:
    failures.append(f'generic path: message does not surface the cause: {message!r}')

proc.stdin.close()
try:
    proc.wait(timeout=10)
except subprocess.TimeoutExpired:
    proc.kill()
stderr_text = proc.stderr.read()
if 'Traceback' not in stderr_text:
    failures.append('generic path: no traceback on stderr')

if failures:
    for f in failures:
        print('FAIL:', f)
    sys.exit(1)
print('PASS')
