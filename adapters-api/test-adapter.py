#!/usr/bin/env python3
"""Stdio self-test for an API-key adapter folder.

Usage: python3 test-adapter.py <folder> [--with-key]
Without --with-key the process env has the provider key REMOVED:
describe must report auth missing and session.create must fail
with errorKind auth_missing. With --with-key a dummy key is set:
session.create must succeed and session.send must end in a
turn.failed with errorKind auth_expired (the real API rejects the
dummy key), proving the HTTP path works end to end.
"""
import json
import os
import subprocess
import sys
import threading
import time

folder = sys.argv[1]
with_key = '--with-key' in sys.argv

sys.path.insert(0, folder)
import core as adapter_core  # noqa: E402

key_env = adapter_core.KEY_ENV
env = dict(os.environ)
env.pop(key_env, None)
if with_key:
    env[key_env] = 'dummy-key-for-self-test'
import shutil
import tempfile
state_dir = os.path.join(tempfile.gettempdir(), f'adapter-test-{adapter_core.ADAPTER_ID}')
shutil.rmtree(state_dir, ignore_errors=True)

proc = subprocess.Popen(
    [sys.executable, os.path.join(folder, 'main.py'), '--state-dir', state_dir],
    stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, encoding='utf-8', env=env)

responses = {}
events = []
lock = threading.Lock()


def reader():
    for line in proc.stdout:
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        with lock:
            if 'id' in msg and ('result' in msg or 'error' in msg):
                responses[msg['id']] = msg
            elif msg.get('method') == 'event':
                events.append(msg['params'])


threading.Thread(target=reader, daemon=True).start()
_seq = [0]


def call(method, params, timeout=20):
    _seq[0] += 1
    rid = _seq[0]
    req = {'jsonrpc': '2.0', 'id': rid, 'method': method,
           'params': params, 'protocolVersion': '1'}
    proc.stdin.write(json.dumps(req) + '\n')
    proc.stdin.flush()
    deadline = time.time() + timeout
    while time.time() < deadline:
        with lock:
            if rid in responses:
                return responses[rid]
        time.sleep(0.05)
    raise TimeoutError(method)


def wait_event(type_, timeout=30):
    deadline = time.time() + timeout
    while time.time() < deadline:
        with lock:
            for ev in events:
                if ev.get('type') == type_:
                    return ev
        time.sleep(0.05)
    return None


fails = []


def check(name, cond, extra=''):
    print(('PASS' if cond else 'FAIL'), name, extra)
    if not cond:
        fails.append(name)


r = call('describe', {})
res = r.get('result') or {}
caps = res.get('capabilities') or {}
check('describe.protocolVersion', res.get('protocolVersion') == '1')
check('describe.adapter.id', (res.get('adapter') or {}).get('id') == adapter_core.ADAPTER_ID)
check('describe.caps.orchestration', caps.get('orchestration') is True)
check('describe.caps.hostTools', caps.get('hostTools') is True)
check('describe.caps.canEdit_true', caps.get('canEdit') is True)
check('describe.caps.canStream', caps.get('canStream') is True)
check('describe.models_nonempty', len(caps.get('models') or []) > 0,
      f"({len(caps.get('models') or [])} models)")
auth = res.get('auth') or {}
if with_key:
    check('describe.auth_ok', auth.get('status') == 'ok', f"({auth.get('status')})")
else:
    check('describe.auth_missing', auth.get('status') == 'missing', f"({auth.get('status')})")

r = call('no.such.method', {})
check('unknown_method_-32601', (r.get('error') or {}).get('code') == -32601)

cwd = os.path.abspath(folder)
r = call('session.create', {'sessionId': 'test-s1', 'cwd': cwd, 'role': 'edit',
                            'operationId': 'op-create-1'})
if with_key:
    check('create.ok', (r.get('result') or {}).get('ok') is True, json.dumps(r)[:200])
    ev = wait_event('session.started', 10)
    check('event.session.started', ev is not None)
    r = call('session.send', {'sessionId': 'test-s1', 'text': 'ping',
                              'operationId': 'op-send-1'})
    check('send.ok', (r.get('result') or {}).get('ok') is True, json.dumps(r)[:200])
    ev = wait_event('turn.failed', 60)
    check('event.turn.failed', ev is not None)
    if ev:
        check('turn.failed.kind_auth', ev.get('errorKind') in ('auth_expired', 'auth_missing'),
              f"({ev.get('errorKind')}: {str(ev.get('detail'))[:120]})")
    r = call('session.stop', {'sessionId': 'test-s1', 'operationId': 'op-stop-1'})
    check('stop.ok', (r.get('result') or {}).get('ok') is True)
    ev = wait_event('session.completed', 10)
    check('event.session.completed', ev is not None)
    r = call('session.replay', {'sessionId': 'test-s1', 'fromSeq': 0})
    evs = (r.get('result') or {}).get('events') or []
    check('replay.events', len(evs) >= 3, f'({len(evs)} events)')
else:
    err = r.get('error') or {}
    check('create.auth_missing', (err.get('data') or {}).get('errorKind') == 'auth_missing',
          f"({(err.get('data') or {}).get('errorKind')})")

proc.stdin.close()
proc.wait(timeout=10)
print('RESULT:', 'ALL PASS' if not fails else f'FAILURES: {fails}')
sys.exit(1 if fails else 0)
