"""Live smoke driver for the OpenCode adapter (runs on the PC).

Spawns the adapter over stdio, then drives:
  describe -> session.create -> session.send (one trivial prompt)
  -> session.stop
and prints a compact verdict per step. Events are collected until
turn.completed / turn.failed for the send. Exits non-zero if any
step fails.

Usage: python test_driver.py --cli <opencode.exe> --cwd <project dir>
"""
from __future__ import annotations

import argparse
import json
from pathlib import Path
import subprocess
import sys
import threading
import time

HERE = Path(__file__).resolve().parent


class AdapterConn:
    def __init__(self, cli, state_dir):
        self.proc = subprocess.Popen(
            [sys.executable, str(HERE / 'main.py'),
             '--state-dir', str(state_dir), '--cli', cli],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, text=True, encoding='utf-8', bufsize=1)
        self._next_id = 0
        self._lock = threading.Lock()
        self.responses = {}
        self.events = []
        self._cond = threading.Condition()
        self._reader = threading.Thread(target=self._read_loop, daemon=True)
        self._reader.start()

    def _read_loop(self):
        for line in self.proc.stdout:
            line = line.strip()
            if not line:
                continue
            try:
                msg = json.loads(line)
            except ValueError:
                continue
            with self._cond:
                if 'id' in msg and ('result' in msg or 'error' in msg):
                    self.responses[msg['id']] = msg
                elif msg.get('method') == 'event':
                    self.events.append(msg.get('params') or {})
                self._cond.notify_all()

    def request(self, method, params, timeout=120):
        with self._lock:
            self._next_id += 1
            rid = self._next_id
        line = json.dumps({'jsonrpc': '2.0', 'id': rid, 'method': method,
                           'params': params, 'protocolVersion': '1'}, ensure_ascii=False)
        self.proc.stdin.write(line + '\n')
        self.proc.stdin.flush()
        deadline = time.time() + timeout
        with self._cond:
            while rid not in self.responses:
                left = deadline - time.time()
                if left <= 0:
                    raise TimeoutError(f'no response for {method}')
                self._cond.wait(left)
        return self.responses.pop(rid)

    def wait_event(self, pred, timeout):
        deadline = time.time() + timeout
        with self._cond:
            while True:
                for ev in self.events:
                    if pred(ev):
                        return ev
                left = deadline - time.time()
                if left <= 0:
                    return None
                self._cond.wait(left)

    def close(self):
        try:
            self.proc.stdin.close()
        except Exception:
            pass
        try:
            self.proc.wait(timeout=10)
        except Exception:
            self.proc.kill()


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument('--cli', required=True)
    ap.add_argument('--cwd', required=True)
    ap.add_argument('--model', default=None)
    ap.add_argument('--effort', default=None)
    ap.add_argument('--prompt', default='Reply with exactly this token and nothing else: OPENCODE_OK')
    ap.add_argument('--turn-timeout', type=float, default=240)
    ap.add_argument('--auto-approve', action='store_true')
    args = ap.parse_args()

    state_dir = Path(args.cwd) / f'.adapter-test-state-{int(time.time())}'
    conn = AdapterConn(args.cli, state_dir)
    if args.auto_approve:
        answered = set()

        def approve_loop():
            n = [0]

            def run():
                while True:
                    time.sleep(1)
                    for ev in list(conn.events):
                        if ev.get('type') == 'approval.requested' and ev.get('approvalId') not in answered:
                            answered.add(ev['approvalId'])
                            print(f"AUTO-APPROVE {ev.get('approvalId')} summary={str(ev.get('summary'))[:80]}", flush=True)
                            n[0] += 1
                            try:
                                conn.request('approval.respond', {
                                    'operationId': f'op-approve-{n[0]}',
                                    'approvalId': ev['approvalId'], 'decision': 'allow',
                                }, timeout=30)
                            except Exception as e:
                                print(f'APPROVE FAIL {e}', flush=True)

            run()
        threading.Thread(target=approve_loop, daemon=True).start()
    ok = True
    try:
        r = conn.request('describe', {})
        res = r.get('result') or {}
        caps = res.get('capabilities') or {}
        models = caps.get('models') or []
        print(f"DESCRIBE ok models={len(models)} auth={(res.get('auth') or {}).get('status')}", flush=True)
        for m in models[:8]:
            print(f"  model: {m.get('id')}{' (default)' if m.get('isDefault') else ''}", flush=True)

        sid = 's-oc-test-1'
        create_params = {
            'operationId': 'op-create-1', 'sessionId': sid, 'cwd': args.cwd,
            'role': 'edit',
            'permissionPolicy': {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'},
        }
        if args.model:
            create_params['model'] = args.model
        if args.effort:
            create_params['effort'] = args.effort
        r = conn.request('session.create', create_params, timeout=120)
        if 'error' in r:
            print(f"CREATE FAIL {r['error']}", flush=True)
            ok = False
        else:
            started = conn.wait_event(lambda e: e.get('type') == 'session.started' and e.get('sessionId') == sid, 10)
            print(f"CREATE ok started_model={(started or {}).get('model')} started_effort={(started or {}).get('effort')}", flush=True)

            r = conn.request('session.send', {
                'operationId': 'op-send-1', 'sessionId': sid, 'text': args.prompt,
            }, timeout=30)
            if 'error' in r:
                print(f"SEND FAIL {r['error']}", flush=True)
                ok = False
            else:
                end = conn.wait_event(
                    lambda e: e.get('type') in ('turn.completed', 'turn.failed') and e.get('sessionId') == sid,
                    args.turn_timeout)
                if end is None:
                    print('TURN TIMEOUT', flush=True)
                    ok = False
                elif end.get('type') == 'turn.failed':
                    print(f"TURN FAILED kind={end.get('errorKind')} detail={str(end.get('detail'))[:200]}", flush=True)
                    ok = False
                else:
                    final = str(end.get('finalText') or '')
                    print(f"TURN OK finalText={final[:200]!r}", flush=True)
                    kinds = [e.get('type') for e in conn.events]
                    print(f"EVENTS {kinds}", flush=True)

            r = conn.request('session.stop', {'operationId': 'op-stop-1', 'sessionId': sid}, timeout=60)
            print(f"STOP {'ok' if 'error' not in r else r['error']}", flush=True)
    finally:
        conn.close()
    print('VERDICT ' + ('PASS' if ok else 'FAIL'), flush=True)
    return 0 if ok else 1


if __name__ == '__main__':
    sys.exit(main())
