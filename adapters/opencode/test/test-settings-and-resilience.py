#!/usr/bin/env python3
"""Unit tests for OpenCode adapter Task 2A (next-turn policy/model/effort overrides)
and Task 3 (turn idle no-event timeout watchdog + non-blocking session.stop/interrupt).
"""
import json
import os
from pathlib import Path
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import core  # noqa: E402


FAKE_OPENCODE = r"""#!/usr/bin/env python3
import json
import os
import sys
import threading
import time

LOG_PATH = os.environ.get('FAKE_OC_LOG', '')
SCENARIO = os.environ.get('FAKE_OC_SCENARIO', 'normal')
LOCK = threading.Lock()


def log(obj):
    if not LOG_PATH:
        return
    with LOCK:
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(json.dumps(obj, ensure_ascii=False) + '\n')


def send(obj):
    with LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
        sys.stdout.flush()


state = {'model': 'opencode/m1', 'effort': 'low', 'mode': 'build'}
pending_perm = {}


def config_options():
    return [
        {'id': 'model', 'category': 'model', 'currentValue': state['model'],
         'options': [{'value': 'opencode/m1', 'name': 'M1'}, {'value': 'opencode/m2', 'name': 'M2'}, {'value': 'opencode/m-limited', 'name': 'M-Limited'}]},
        {'id': 'effort', 'category': 'thought_level', 'currentValue': state['effort'],
         'options': [{'value': 'default', 'name': 'default'}, {'value': 'low', 'name': 'low'}, {'value': 'high', 'name': 'high'}]},
        {'id': 'mode', 'category': 'mode', 'currentValue': state['mode'],
         'options': [{'value': 'build', 'name': 'Build'}, {'value': 'plan', 'name': 'Plan'}]},
    ]


def handle(msg):
    rid = msg.get('id')
    method = msg.get('method')
    params = msg.get('params') or {}
    if rid is not None and method is None:
        cb = pending_perm.pop(rid, None)
        if cb:
            cb(msg.get('result') or {})
        return
    log({'method': method, 'params': params})
    if method == 'initialize':
        send({'jsonrpc': '2.0', 'id': rid, 'result': {'protocolVersion': 1, 'agentCapabilities': {}, 'authMethods': []}})
    elif method in ('session/new', 'session/load'):
        send({'jsonrpc': '2.0', 'id': rid, 'result': {'sessionId': 'acp-1', 'configOptions': config_options()}})
    elif method == 'session/set_config_option':
        cid, val = params.get('configId'), params.get('value')
        if cid in ('model',):
            state['model'] = val
        elif cid in ('effort', 'thought_level'):
            state['effort'] = val
        elif cid == 'mode':
            state['mode'] = val
        send({'jsonrpc': '2.0', 'id': rid, 'result': {'configOptions': config_options()}})
    elif method == 'session/prompt':
        text = ''.join(b.get('text', '') for b in (params.get('prompt') or []))
        if 'HANG_SILENT' in text:
            return
        if 'STREAM_LONG' in text:
            for i in range(6):
                time.sleep(0.1)
                send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
                    'sessionId': 'acp-1',
                    'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': f'p{i} '}},
                }})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
        elif 'APPROVAL_SLOW' in text:
            ev = threading.Event()
            res = {}
            def on_p(r):
                res.update(r)
                ev.set()
            pending_perm[901] = on_p
            send({'jsonrpc': '2.0', 'id': 901, 'method': 'session/request_permission', 'params': {
                'sessionId': 'acp-1',
                'toolCall': {'toolCallId': 'tc-1', 'title': 'Run cmd', 'rawInput': {'cmd': 'echo hi'}},
                'options': [{'optionId': 'allow1', 'kind': 'allow_once'}, {'optionId': 'rej1', 'kind': 'reject_once'}],
            }})
            ev.wait(10)
            time.sleep(0.1)
            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
                'sessionId': 'acp-1',
                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': 'PERM_DONE'}},
            }})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
        else:
            reply = f"{state['model']}|{state['effort']}|{state['mode']}"
            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
                'sessionId': 'acp-1',
                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': reply}},
            }})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
    else:
        if rid is not None:
            send({'jsonrpc': '2.0', 'id': rid, 'result': {}})


for line in sys.stdin:
    line = line.strip()
    if not line:
        continue
    try:
        msg = json.loads(line)
    except ValueError:
        continue
    threading.Thread(target=handle, args=(msg,), daemon=True).start()
"""


def wait_for(pred, timeout=8.0):
    end = time.monotonic() + timeout
    while time.monotonic() < end:
        v = pred()
        if v:
            return v
        time.sleep(0.02)
    raise AssertionError('timeout')


class OpencodeSettingsAndResilienceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='oc-sr-test-'))
        self.cli = self.tmp / 'fake-opencode.py'
        self.cli.write_text(FAKE_OPENCODE, encoding='utf-8')
        self.cli.chmod(0o755)
        self.log = self.tmp / 'oc-log.jsonl'
        os.environ['FAKE_OC_LOG'] = str(self.log)

    def tearDown(self):
        os.environ.pop('FAKE_OC_LOG', None)

    def test_next_turn_overrides_watchdog_and_nonblocking_stop(self):
        events = []
        adapter = core.OpencodeAdapter(
            self.tmp / 'state', cli=str(self.cli),
            turn_idle_timeout_sec=0.35, emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': 'op-c', 'sessionId': 's1',
                'cwd': str(self.tmp), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'},
                'model': 'opencode/m1', 'effort': 'low',
            })
            # Invalid override rejects synchronously without mutating session
            with self.assertRaises(core.AdapterError) as cm:
                adapter.request('session.send', {
                    'protocolVersion': '1', 'operationId': 'op-bad', 'sessionId': 's1',
                    'text': 'x', 'model': 'no-such-model',
                })
            self.assertEqual(cm.exception.kind, 'protocol_error')
            self.assertEqual(adapter.sessions['s1']['model'], 'opencode/m1')

            # Next turn with updated model/effort/mode applied live via session/set_config_option
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s1', 'sessionId': 's1',
                'text': 'HELLO',
                'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'never'},
                'model': 'opencode/m2', 'effort': 'high',
            })
            t1 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t1'), None))
            self.assertEqual(t1['finalText'], 'opencode/m2|high|plan')

            # Switch back to edit and test long streaming + slow approval + silent hang
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s2', 'sessionId': 's1',
                'text': 'STREAM_LONG',
                'permissionPolicy': {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'},
            })
            t2 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t2'), None))
            self.assertIn('p5', t2['finalText'])

            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s3', 'sessionId': 's1', 'text': 'APPROVAL_SLOW'})
            ap = wait_for(lambda: next((e for e in events if e['type'] == 'approval.requested' and e['turnId'] == 's1-t3'), None))
            time.sleep(0.55)
            self.assertFalse(any(e['type'] == 'turn.failed' and e['turnId'] == 's1-t3' for e in events))
            adapter.request('approval.respond', {'protocolVersion': '1', 'operationId': 'op-r1', 'approvalId': ap['approvalId'], 'decision': 'allow'})
            t3 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t3'), None))
            self.assertEqual(t3['finalText'], 'PERM_DONE')

            # Silent hang -> idle timeout fires
            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s4', 'sessionId': 's1', 'text': 'HANG_SILENT'})
            tf = wait_for(lambda: next((e for e in events if e['type'] == 'turn.failed' and e['turnId'] == 's1-t4'), None))
            self.assertEqual(tf['errorKind'], 'timeout')
            self.assertIsNone(adapter.sessions['s1']['turn'])

            # Hung turn -> stop returns immediately (<0.5s, not blocked 8s+5s!) and emits turn.failed -> session.completed
            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s5', 'sessionId': 's1', 'text': 'HANG_SILENT'})
            wait_for(lambda: adapter.sessions['s1']['turn'] is not None)
            t0 = time.monotonic()
            adapter.request('session.stop', {'protocolVersion': '1', 'operationId': 'op-stop', 'sessionId': 's1'})
            self.assertLess(time.monotonic() - t0, 0.5)
            types = [e['type'] for e in events]
            idx = len(types) - 1 - types[::-1].index('turn.failed')
            self.assertEqual(events[idx]['errorKind'], 'interrupted')
            self.assertEqual(types[idx + 1:], ['session.completed'])

            # Resume with updated policy/model/effort
            adapter.request('session.resume', {
                'protocolVersion': '1', 'operationId': 'op-res', 'sessionId': 's1',
                'text': 'RESUMED', 'model': 'opencode/m1', 'effort': 'high',
                'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'},
            })
            t6 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t6'), None))
            self.assertEqual(t6['finalText'], 'opencode/m1|high|build')

            # Cross-boundary switch to a model with no supported efforts clears stored effort cleanly
            adapter._models = [
                {'id': 'opencode/m1', 'label': 'M1', 'efforts': ['low', 'high'], 'defaultEffort': 'low', 'isDefault': True},
                {'id': 'opencode/m-limited', 'label': 'M-Limited', 'efforts': [], 'defaultEffort': None, 'isDefault': False},
            ]
            adapter._models_at = time.time()
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s7', 'sessionId': 's1',
                'text': 'SWITCH_LIMITED', 'model': 'opencode/m-limited', 'effort': None,
            })
            t7 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t7'), None))
            self.assertEqual(t7['finalText'], 'opencode/m-limited|default|build')
            self.assertIsNone(adapter.sessions['s1']['effort'])
        finally:
            adapter.shutdown()


if __name__ == '__main__':
    unittest.main(verbosity=2)
