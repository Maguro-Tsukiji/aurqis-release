#!/usr/bin/env python3
"""Unit tests for Antigravity adapter Task 2A (next-turn policy/model/effort overrides)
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


FAKE_AGY = r"""#!/usr/bin/env python3
import json
import sys
import threading
import time


def send(obj):
    sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
    sys.stdout.flush()


state = {'model': 'gemini-4-neon', 'effort': 'high', 'mode': 'default'}
pending_perm = {}


def config_options():
    return [
        {'id': 'model', 'category': 'model', 'currentValue': state['model'],
         'options': [
             {'value': 'gemini-4-neon', 'name': 'Neon'},
             {'value': 'gemini-4-argon', 'name': 'Argon'},
             {'value': 'gpt-oss-120b-medium', 'name': 'GPT-OSS'},
         ]},
        {'id': 'effort', 'category': 'thought_level', 'currentValue': state['effort'],
         'options': [{'value': 'low', 'name': 'low'}, {'value': 'medium', 'name': 'medium'}, {'value': 'high', 'name': 'high'}, {'value': 'xhigh', 'name': 'xhigh'}]},
        {'id': 'mode', 'category': 'mode', 'currentValue': state['mode'],
         'options': [{'value': 'default', 'name': 'Default'}, {'value': 'auto', 'name': 'Auto'}, {'value': 'plan', 'name': 'Plan'}]},
    ]


def available_models():
    return [{'modelId': f'{m}-{e}'} for m in ('gemini-4-neon', 'gemini-4-argon') for e in ('low', 'medium', 'high')] + [
        {'modelId': 'gemini-4-neon-xhigh'},
        {'modelId': 'gpt-oss-120b-medium'},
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
    if method == 'initialize':
        send({'jsonrpc': '2.0', 'id': rid, 'result': {'protocolVersion': 1, 'agentCapabilities': {}, 'authMethods': []}})
    elif method in ('session/new', 'session/load'):
        send({'jsonrpc': '2.0', 'id': rid, 'result': {
            'sessionId': 'agy-1', 'configOptions': config_options(),
            'models': {'availableModels': available_models()},
        }})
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
                    'sessionId': 'agy-1',
                    'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': f'p{i} '}},
                }})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
        elif 'APPROVAL_SLOW' in text:
            ev = threading.Event()
            pending_perm[901] = lambda r: ev.set()
            send({'jsonrpc': '2.0', 'id': 901, 'method': 'session/request_permission', 'params': {
                'sessionId': 'agy-1',
                'toolCall': {'toolCallId': 'tc-1', 'title': 'Run cmd', 'rawInput': {'cmd': 'echo hi'}},
                'options': [{'optionId': 'allow1', 'kind': 'allow_once'}, {'optionId': 'rej1', 'kind': 'reject_once'}],
            }})
            ev.wait(10)
            time.sleep(0.1)
            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
                'sessionId': 'agy-1',
                'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': 'PERM_DONE'}},
            }})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
        else:
            reply = f"{state['model']}|{state['effort']}|{state['mode']}"
            send({'jsonrpc': '2.0', 'method': 'session/update', 'params': {
                'sessionId': 'agy-1',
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


class AntigravitySettingsAndResilienceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='agy-sr-test-'))
        self.cli = self.tmp / 'fake-agy.py'
        self.cli.write_text(FAKE_AGY, encoding='utf-8')
        self.cli.chmod(0o755)

    def test_next_turn_overrides_watchdog_and_nonblocking_stop(self):
        events = []
        adapter = core.AntigravityAdapter(
            self.tmp / 'state', cli=str(self.cli),
            turn_idle_timeout_sec=0.35, emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': 'op-c', 'sessionId': 's1',
                'cwd': str(self.tmp), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'},
                'model': 'gemini-4-neon', 'effort': 'high',
            })
            # Invalid override rejects synchronously without mutating session
            with self.assertRaises(core.AdapterError) as cm:
                adapter.request('session.send', {
                    'protocolVersion': '1', 'operationId': 'op-bad', 'sessionId': 's1',
                    'text': 'x', 'model': 'gemini-4-argon', 'effort': 'xhigh',
                })
            self.assertEqual(cm.exception.kind, 'protocol_error')
            self.assertEqual(adapter.sessions['s1']['model'], 'gemini-4-neon')

            # Next turn applies updated policy/model/effort live via session/set_config_option
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s1', 'sessionId': 's1',
                'text': 'HELLO',
                'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'},
                'model': 'gemini-4-argon', 'effort': 'low',
            })
            t1 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t1'), None))
            self.assertEqual(t1['finalText'], 'gemini-4-argon|low|auto')

            # Streaming events prevent false idle timeout
            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s2', 'sessionId': 's1', 'text': 'STREAM_LONG'})
            t2 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t2'), None))
            self.assertIn('p5', t2['finalText'])

            # Approval wait prevents false idle timeout
            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s3', 'sessionId': 's1', 'text': 'APPROVAL_SLOW'})
            ap = wait_for(lambda: next((e for e in events if e['type'] == 'approval.requested' and e['turnId'] == 's1-t3'), None))
            time.sleep(0.55)
            self.assertFalse(any(e['type'] == 'turn.failed' and e['turnId'] == 's1-t3' for e in events))
            adapter.request('approval.respond', {'protocolVersion': '1', 'operationId': 'op-r1', 'approvalId': ap['approvalId'], 'decision': 'allow'})
            t3 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t3'), None))
            self.assertEqual(t3['finalText'], 'PERM_DONE')

            # Silence triggers idle timeout
            adapter.request('session.send', {'protocolVersion': '1', 'operationId': 'op-s4', 'sessionId': 's1', 'text': 'HANG_SILENT'})
            tf = wait_for(lambda: next((e for e in events if e['type'] == 'turn.failed' and e['turnId'] == 's1-t4'), None))
            self.assertEqual(tf['errorKind'], 'timeout')

            # Non-blocking stop on hung turn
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
                'text': 'RESUMED', 'model': 'gemini-4-neon', 'effort': 'xhigh',
                'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'on-request'},
            })
            t6 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t6'), None))
            self.assertEqual(t6['finalText'], 'gemini-4-neon|xhigh|plan')

            # Cross-boundary model switch with omitted/null effort resets incompatible xhigh -> high instead of throwing protocol_error
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s7', 'sessionId': 's1',
                'text': 'SWITCH_ARGON', 'model': 'gemini-4-argon', 'effort': None,
            })
            t7 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t7'), None))
            self.assertEqual(t7['finalText'], 'gemini-4-argon|high|plan')
            self.assertEqual(adapter.sessions['s1']['effort'], 'high')

            # Switching to model with no effort support clears effort cleanly
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': 'op-s8', 'sessionId': 's1',
                'text': 'SWITCH_NO_EFFORT', 'model': 'gpt-oss-120b-medium',
            })
            t8 = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 's1-t8'), None))
            self.assertTrue(t8['finalText'].startswith('gpt-oss-120b-medium|'))
            self.assertIsNone(adapter.sessions['s1']['effort'])
        finally:
            adapter.shutdown()


if __name__ == '__main__':
    unittest.main(verbosity=2)
