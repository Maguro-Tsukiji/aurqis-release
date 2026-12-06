"""Unit tests for Codex adapter Task 2A (next-turn policy/model/effort overrides)
and Task 3 (post-thread/resume inspection, turn idle no-event watchdog, and non-blocking
session.stop / session.interrupt).

Uses a local fake `codex app-server` script over stdio JSON-RPC — no real Codex CLI
or API tokens needed. Run: python3 adapters/codex/test/test_settings_and_resilience.py
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import threading
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))

import core  # noqa: E402


FAKE_CODEX_SCRIPT = r"""#!/usr/bin/env python3
import json
import os
import sys
import threading
import time

LOG_PATH = os.environ.get('FAKE_CODEX_LOG', '')
SCENARIO = os.environ.get('FAKE_CODEX_SCENARIO', 'normal')
WRITE_LOCK = threading.Lock()


def log(obj):
    if not LOG_PATH:
        return
    with WRITE_LOCK:
        with open(LOG_PATH, 'a', encoding='utf-8') as f:
            f.write(json.dumps(obj, ensure_ascii=False) + '\n')


def send(obj):
    with WRITE_LOCK:
        sys.stdout.write(json.dumps(obj, ensure_ascii=False) + '\n')
        sys.stdout.flush()


MODELS = [
    {
        'model': 'gpt-6-astra',
        'displayName': 'GPT-6 Astra',
        'supportedReasoningEfforts': [{'reasoningEffort': 'low'}, {'reasoningEffort': 'medium'}, {'reasoningEffort': 'high'}],
        'defaultReasoningEffort': 'medium',
        'isDefault': True,
    },
    {
        'model': 'gpt-6-mini',
        'displayName': 'GPT-6 Mini',
        'supportedReasoningEfforts': [{'reasoningEffort': 'low'}, {'reasoningEffort': 'high'}],
        'defaultReasoningEffort': 'low',
        'isDefault': False,
    },
    {
        'model': 'gpt-6-fast',
        'displayName': 'GPT-6 Fast',
        'supportedReasoningEfforts': [],
        'defaultReasoningEffort': None,
        'isDefault': False,
    },
]

turn_seq = 0
thread_state = {
    'id': '00000000-0000-4000-8000-000000000101',
    'model': 'gpt-6-astra',
    'effort': 'medium',
    'sandbox': {'type': 'readOnly', 'networkAccess': False},
    'approvalPolicy': 'untrusted',
    'turns': [],
    'status': {'type': 'idle'},
}
pending_approvals = {}


def handle(msg):
    global turn_seq
    method = msg.get('method')
    rid = msg.get('id')
    params = msg.get('params') or {}
    if rid is not None and method is None:
        # Response to our server->client approval request
        cb = pending_approvals.pop(rid, None)
        if cb:
            cb(msg.get('result') or {})
        return
    log({'method': method, 'params': params})
    if method == 'initialize':
        send({'id': rid, 'result': {'serverInfo': {'name': 'fake-codex', 'version': '0.171.0'}}})
    elif method == 'initialized':
        return
    elif method == 'account/read':
        send({'id': rid, 'result': {'account': {'type': 'chatgpt'}}})
    elif method == 'model/list':
        send({'id': rid, 'result': {'data': MODELS, 'nextCursor': None}})
    elif method == 'config/read':
        send({'id': rid, 'result': {'config': {'mcp_servers': {}, 'skills': {'config': []}}}})
    elif method == 'skills/list':
        send({'id': rid, 'result': {'data': []}})
    elif method == 'account/rateLimits/read':
        send({'id': rid, 'result': {'rateLimits': {}}})
    elif method == 'thread/start':
        if params.get('model'):
            thread_state['model'] = params['model']
        eff = (params.get('config') or {}).get('model_reasoning_effort')
        if eff:
            thread_state['effort'] = eff
        sb = 'workspaceWrite' if params.get('sandbox') == 'workspace-write' else 'readOnly'
        thread_state['sandbox'] = {'type': sb, 'networkAccess': False}
        send({'id': rid, 'result': {
            'thread': {'id': thread_state['id'], 'status': {'type': 'idle'}, 'turns': []},
            'model': thread_state['model'],
            'reasoningEffort': thread_state['effort'],
            'sandbox': thread_state['sandbox'],
            'approvalPolicy': params.get('approvalPolicy', 'untrusted'),
        }})
    elif method == 'thread/resume':
        if params.get('model'):
            thread_state['model'] = params['model']
        eff = (params.get('config') or {}).get('model_reasoning_effort')
        if eff:
            thread_state['effort'] = eff
        turns_out = [] if params.get('excludeTurns') else list(thread_state['turns'])
        if SCENARIO == 'resume_turn_aborted':
            turns_out = [{'id': 'nt-1', 'status': 'interrupted', 'items': [{'type': 'turn_aborted'}], 'error': None}]
            status_out = {'type': 'idle'}
        elif SCENARIO == 'resume_turn_completed':
            turns_out = [{'id': 'nt-1', 'status': 'completed', 'items': [{'type': 'agentMessage', 'text': 'RESUMED_OK'}], 'error': None}]
            status_out = {'type': 'idle'}
        elif SCENARIO == 'resume_no_active_turn':
            turns_out = []
            status_out = {'type': 'idle'}
        elif SCENARIO == 'resume_inprogress_missing_status':
            turns_out = [{'id': 'nt-1', 'status': 'inProgress', 'items': [], 'error': None}]
            status_out = None
        elif SCENARIO == 'resume_stale_completed_turn':
            stale_id = os.environ.get('FAKE_CODEX_STALE_TURN_ID', 'nt-stale-1')
            turns_out = [{'id': stale_id, 'status': 'completed', 'items': [{'type': 'agentMessage', 'text': 'STALE_REPLAYED'}], 'error': None}]
            status_out = {'type': 'idle'}
        else:
            status_out = thread_state['status']
        send({'id': rid, 'result': {
            'thread': {'id': thread_state['id'], 'status': status_out, 'turns': turns_out},
            'model': thread_state['model'],
            'reasoningEffort': thread_state['effort'],
            'sandbox': thread_state['sandbox'],
            'approvalPolicy': params.get('approvalPolicy', 'untrusted'),
        }})
    elif method == 'thread/read':
        if SCENARIO == 'status_idle_aborted':
            turns_out = [{'id': 'nt-1', 'status': 'turn_aborted', 'items': [], 'error': None}]
            status_out = {'type': 'idle'}
        else:
            turns_out = list(thread_state['turns'])
            status_out = thread_state['status']
        send({'id': rid, 'result': {'thread': {'id': thread_state['id'], 'status': status_out, 'turns': turns_out}}})
    elif method == 'turn/interrupt':
        if SCENARIO in ('hung_stop', 'hung_interrupt'):
            # Simulate hung app-server that ignores turn/interrupt and never replies
            return
        send({'id': rid, 'result': {}})
    elif method == 'turn/start':
        turn_seq += 1
        nt_id = f'nt-{os.getpid()}-{turn_seq}'
        text = ''.join(b.get('text', '') for b in (params.get('input') or []))
        if 'HANG_TURN_START' in text:
            time.sleep(0.25)
            send({'id': rid, 'result': {'turn': {'id': nt_id, 'status': 'inProgress', 'items': [], 'error': None}}})
            return
        send({'id': rid, 'result': {'turn': {'id': nt_id, 'status': 'inProgress', 'items': [], 'error': None}}})
        send({'method': 'turn/started', 'params': {'threadId': thread_state['id'], 'turn': {'id': nt_id, 'status': 'inProgress'}}})

        def run():
            if 'ASK_CMD' in text:
                ap_done = threading.Event()
                ap_res = {}
                def on_ap(r):
                    ap_res.update(r)
                    ap_done.set()
                ap_rid = 5000 + turn_seq
                pending_approvals[ap_rid] = on_ap
                send({'id': ap_rid, 'method': 'item/commandExecution/requestApproval',
                      'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'itemId': 'it-cmd', 'command': 'echo hi'}})
                ap_done.wait(10)
                reply = f"CMD:{ap_res.get('decision')}"
                send({'method': 'item/completed', 'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'item': {'type': 'agentMessage', 'id': 'm1', 'text': reply}}})
                send({'method': 'turn/completed', 'params': {'threadId': thread_state['id'], 'turn': {'id': nt_id, 'status': 'completed'}}})
            elif 'HANG_SILENT' in text:
                # Never emit turn/completed or any further native events
                return
            elif 'STATUS_IDLE_ABORT' in text:
                time.sleep(0.05)
                send({'method': 'thread/status/changed', 'params': {'threadId': thread_state['id'], 'status': {'type': 'idle'}}})
                return
            elif 'STREAM_LONG' in text:
                for i in range(6):
                    time.sleep(0.12)
                    send({'method': 'item/reasoning/summaryTextDelta', 'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'delta': f'tick{i} '}})
                send({'method': 'item/completed', 'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'item': {'type': 'agentMessage', 'id': 'm1', 'text': 'LONG_OK'}}})
                send({'method': 'turn/completed', 'params': {'threadId': thread_state['id'], 'turn': {'id': nt_id, 'status': 'completed'}}})
            elif 'APPROVAL_SLOW' in text:
                ap_done = threading.Event()
                ap_res = {}
                def on_ap(r):
                    ap_res.update(r)
                    ap_done.set()
                ap_rid = 6000 + turn_seq
                pending_approvals[ap_rid] = on_ap
                send({'id': ap_rid, 'method': 'item/commandExecution/requestApproval',
                      'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'itemId': 'it-cmd', 'command': 'echo slow'}})
                ap_done.wait(10)
                time.sleep(0.15)
                send({'method': 'item/completed', 'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'item': {'type': 'agentMessage', 'id': 'm1', 'text': f"SLOW:{ap_res.get('decision')}"}}})
                send({'method': 'turn/completed', 'params': {'threadId': thread_state['id'], 'turn': {'id': nt_id, 'status': 'completed'}}})
            else:
                send({'method': 'item/completed', 'params': {'threadId': thread_state['id'], 'turnId': nt_id, 'item': {'type': 'agentMessage', 'id': 'm1', 'text': f'OK:{text}'}}})
                send({'method': 'turn/completed', 'params': {'threadId': thread_state['id'], 'turn': {'id': nt_id, 'status': 'completed'}}})

        threading.Thread(target=run, daemon=True).start()
    else:
        send({'id': rid, 'result': {}})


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


def make_fake_cli(tmp_dir: Path) -> str:
    cli = tmp_dir / 'fake-codex.py'
    cli.write_text(FAKE_CODEX_SCRIPT, encoding='utf-8')
    cli.chmod(0o755)
    return str(cli)


def wait_for(pred, timeout=8.0):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        val = pred()
        if val:
            return val
        time.sleep(0.02)
    raise AssertionError('timeout waiting for condition')


class CodexSettingsAndResilienceTests(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp(prefix='codex-sr-test-'))
        self.cwd = self.tmp / 'work'
        self.cwd.mkdir()
        self.cli = make_fake_cli(self.tmp)
        self.log = self.tmp / 'native-calls.jsonl'
        self.op_i = 0

    def op(self):
        self.op_i += 1
        return f'op-{self.op_i}'

    def read_native_calls(self):
        if not self.log.exists():
            return []
        return [json.loads(line) for line in self.log.read_text(encoding='utf-8').splitlines() if line.strip()]

    def test_send_and_resume_next_turn_overrides_and_validation(self):
        events = []
        adapter = core.CodexAdapter(
            self.tmp / 'state', cli=self.cli,
            env_extra={'FAKE_CODEX_LOG': str(self.log)},
            emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'on-request'},
                'model': 'gpt-6-astra', 'effort': 'low',
            })
            # Invalid overrides must reject synchronously without mutating stored settings
            with self.assertRaises(core.AdapterError) as cm_model:
                adapter.request('session.send', {
                    'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                    'text': 'bad', 'model': 'no-such-model',
                })
            self.assertEqual(cm_model.exception.kind, 'protocol_error')
            with self.assertRaises(core.AdapterError) as cm_effort:
                adapter.request('session.send', {
                    'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                    'text': 'bad', 'model': 'gpt-6-mini', 'effort': 'medium',  # medium unsupported on gpt-6-mini
                })
            self.assertEqual(cm_effort.exception.kind, 'protocol_error')
            with self.assertRaises(core.AdapterError) as cm_plan:
                adapter.request('session.send', {
                    'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                    'text': 'bad', 'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request', 'detail': 'plan'},
                })
            self.assertEqual(cm_plan.exception.kind, 'protocol_error')
            self.assertEqual(adapter.state['sessions']['s1']['requested'], {'model': 'gpt-6-astra', 'effort': 'low'})
            self.assertEqual(adapter.state['sessions']['s1']['policy']['mode'], 'read-only')

            # Turn 1 with null optional overrides: keeps initial settings
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'text': 'ASK_CMD_1', 'permissionPolicy': None, 'model': None, 'effort': None,
            })
            t1_end = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't1'), None))
            self.assertIn('CMD:decline', t1_end['finalText'])  # exec=none auto-declined

            # Turn 2: update permissionPolicy -> edit/exec=allow, model -> gpt-6-mini, effort -> high (same adapter process!)
            starts_before = adapter.stats['appServerStarts']
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'text': 'ASK_CMD_2',
                'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'},
                'model': 'gpt-6-mini', 'effort': 'high',
            })
            t2_end = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't2'), None))
            self.assertEqual(adapter.stats['appServerStarts'], starts_before)
            self.assertIn('CMD:accept', t2_end['finalText'])  # updated exec=allow took effect immediately!

            turn_starts = [c['params'] for c in self.read_native_calls() if c['method'] == 'turn/start']
            self.assertEqual(len(turn_starts), 2)
            self.assertEqual(turn_starts[0]['sandboxPolicy']['type'], 'readOnly')
            self.assertEqual(turn_starts[0]['approvalPolicy'], 'untrusted')
            self.assertEqual(turn_starts[0]['model'], 'gpt-6-astra')
            self.assertEqual(turn_starts[0]['effort'], 'low')
            self.assertEqual(turn_starts[1]['sandboxPolicy']['type'], 'workspaceWrite')
            self.assertEqual(turn_starts[1]['approvalPolicy'], 'untrusted')
            self.assertEqual(turn_starts[1]['model'], 'gpt-6-mini')
            self.assertEqual(turn_starts[1]['effort'], 'high')

            # Stop then resume with updated policy/model/effort
            adapter.request('session.stop', {'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1'})
            adapter.request('session.resume', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'text': 'ASK_CMD_3',
                'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'on-request'},
                'model': 'gpt-6-astra', 'effort': 'medium',
            })
            t3_end = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't3'), None))
            self.assertIn('CMD:decline', t3_end['finalText'])
            resumes = [c['params'] for c in self.read_native_calls() if c['method'] == 'thread/resume']
            self.assertFalse(resumes[-1]['excludeTurns'])
            self.assertEqual(resumes[-1]['sandbox'], 'read-only')
            self.assertEqual(resumes[-1]['model'], 'gpt-6-astra')
            self.assertEqual(resumes[-1]['config']['model_reasoning_effort'], 'medium')
            turn_starts = [c['params'] for c in self.read_native_calls() if c['method'] == 'turn/start']
            self.assertEqual(turn_starts[-1]['sandboxPolicy']['type'], 'readOnly')
            self.assertEqual(turn_starts[-1]['model'], 'gpt-6-astra')
            self.assertEqual(turn_starts[-1]['effort'], 'medium')

            # Cross-boundary model switch with omitted/null effort resets incompatible stored effort instead of throwing
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'text': 'ASK_CMD_4', 'model': 'gpt-6-mini', 'effort': None,
            })
            wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't4'), None))
            self.assertEqual(adapter.state['sessions']['s1']['requested'], {'model': 'gpt-6-mini', 'effort': 'low'})
            turn_starts = [c['params'] for c in self.read_native_calls() if c['method'] == 'turn/start']
            self.assertEqual(turn_starts[-1]['model'], 'gpt-6-mini')
            self.assertEqual(turn_starts[-1]['effort'], 'low')

            # Switching to a model with no supported efforts clears stored effort to None
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's1',
                'text': 'ASK_CMD_5', 'model': 'gpt-6-fast',
            })
            wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't5'), None))
            self.assertEqual(adapter.state['sessions']['s1']['requested'], {'model': 'gpt-6-fast', 'effort': None})
            turn_starts = [c['params'] for c in self.read_native_calls() if c['method'] == 'turn/start']
            self.assertEqual(turn_starts[-1]['model'], 'gpt-6-fast')
            self.assertNotIn('effort', turn_starts[-1])
        finally:
            adapter.shutdown()

    def test_post_thread_resume_inspection_catches_aborted_and_ended_turns(self):
        for scenario, expected_type, expected_kind in (
            ('resume_turn_aborted', 'turn.failed', 'interrupted'),
            ('resume_turn_completed', 'turn.completed', None),
            ('resume_no_active_turn', 'turn.failed', 'interrupted'),
            ('resume_inprogress_missing_status', 'turn.failed', 'interrupted'),
        ):
            with self.subTest(scenario=scenario):
                s_dir = self.tmp / f'state-{scenario}'
                events = []
                adapter1 = core.CodexAdapter(
                    s_dir, cli=self.cli,
                    env_extra={'FAKE_CODEX_SCENARIO': scenario},
                    emit=events.append,
                )
                adapter1.request('session.create', {
                    'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-res',
                    'cwd': str(self.cwd), 'role': 'edit',
                    'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request'},
                })
                # Simulate an active turn recorded in state before an unclean adapter restart
                with adapter1.lock:
                    adapter1.state['sessions']['s-res']['turnCounter'] = 1
                    adapter1.state['sessions']['s-res']['activeTurn'] = {'id': 't1', 'nativeId': 'nt-1'}
                    adapter1.save()
                adapter1.shutdown()

                # New adapter process restarts and calls session.send (which triggers thread/resume)
                events2 = []
                adapter2 = core.CodexAdapter(
                    s_dir, cli=self.cli,
                    env_extra={'FAKE_CODEX_SCENARIO': scenario},
                    emit=events2.append,
                )
                try:
                    adapter2.request('session.send', {
                        'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-res',
                        'text': 'next after resume',
                    })
                    t2_end = wait_for(lambda: next((e for e in events2 if e['type'] == 'turn.completed' and e['turnId'] == 't2'), None))
                    self.assertEqual(t2_end['turnId'], 't2')
                    t1_end = next((e for e in events2 if e.get('turnId') == 't1' and e['type'] in ('turn.completed', 'turn.failed')), None)
                    self.assertIsNotNone(t1_end, f'expected t1 close event in {events2}')
                    self.assertEqual(t1_end['type'], expected_type)
                    if expected_kind:
                        self.assertEqual(t1_end['errorKind'], expected_kind)
                    if scenario == 'resume_turn_completed':
                        self.assertTrue(any(e['type'] == 'message.completed' and e['turnId'] == 't1' and e['text'] == 'RESUMED_OK' for e in events2))
                    # Ensure t1 closed before session.started(resumed=True) and t2
                    idx_t1 = events2.index(t1_end)
                    idx_started = next(i for i, e in enumerate(events2) if e['type'] == 'session.started')
                    self.assertLess(idx_t1, idx_started)
                    self.assertIsNone(adapter2.turns.get('s-res'))
                    self.assertIsNone(adapter2.state['sessions']['s-res'].get('activeTurn'))
                finally:
                    adapter2.shutdown()

    def test_status_idle_triggers_quick_reconcile_for_turn_aborted(self):
        events = []
        os.environ['AURQIS2_CODEX_STATUS_CHECK_DELAY_SEC'] = '0.1'
        adapter = core.CodexAdapter(
            self.tmp / 'state-idle-abort', cli=self.cli,
            env_extra={'FAKE_CODEX_SCENARIO': 'status_idle_aborted'},
            emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-abort',
                'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request'},
            })
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-abort',
                'text': 'STATUS_IDLE_ABORT',
            })
            tf = wait_for(lambda: next((e for e in events if e['type'] == 'turn.failed' and e['turnId'] == 't1'), None))
            self.assertEqual(tf['errorKind'], 'interrupted')
            self.assertIsNone(adapter.turns.get('s-abort'))
        finally:
            os.environ.pop('AURQIS2_CODEX_STATUS_CHECK_DELAY_SEC', None)
            adapter.shutdown()

    def test_turn_idle_watchdog_timeout_activity_and_approval_wait(self):
        # 1. Silence triggers timeout and clears busy state
        events = []
        adapter = core.CodexAdapter(
            self.tmp / 'state-wd', cli=self.cli,
            turn_idle_timeout_sec=0.35,
            emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-wd',
                'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'on-request', 'approval': 'on-request'},
            })
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-wd',
                'text': 'HANG_SILENT',
            })
            tf = wait_for(lambda: next((e for e in events if e['type'] == 'turn.failed' and e['turnId'] == 't1'), None), timeout=5.0)
            self.assertEqual(tf['errorKind'], 'timeout')
            self.assertIsNone(adapter.turns.get('s-wd'))

            # 2. Long healthy turn emitting native events every 0.12s (total ~0.72s > 0.35s) does NOT time out
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-wd',
                'text': 'STREAM_LONG',
            })
            t2_ok = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't2'), None), timeout=5.0)
            self.assertEqual(t2_ok['finalText'], 'LONG_OK')

            # 3. In-flight approval wait longer than idle timeout (0.6s > 0.35s) does NOT time out
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-wd',
                'text': 'APPROVAL_SLOW',
            })
            ap = wait_for(lambda: next((e for e in events if e['type'] == 'approval.requested' and e['turnId'] == 't3'), None))
            time.sleep(0.6)
            self.assertFalse(any(e['type'] == 'turn.failed' and e['turnId'] == 't3' for e in events))
            adapter.request('approval.respond', {
                'protocolVersion': '1', 'operationId': self.op(),
                'approvalId': ap['approvalId'], 'decision': 'allow',
            })
            t3_ok = wait_for(lambda: next((e for e in events if e['type'] == 'turn.completed' and e['turnId'] == 't3'), None), timeout=5.0)
            self.assertEqual(t3_ok['finalText'], 'SLOW:accept')
        finally:
            adapter.shutdown()

    def test_stop_and_interrupt_never_block_on_hung_turn(self):
        # Test via stdio main.py to verify control_pool + non-blocking op_stop/op_interrupt end-to-end
        env = {**os.environ, 'FAKE_CODEX_SCENARIO': 'hung_stop', 'FAKE_CODEX_LOG': str(self.log), 'PYTHONIOENCODING': 'utf-8'}
        state_dir = self.tmp / 'state-main'
        proc = subprocess.Popen(
            [sys.executable, str(ROOT / 'main.py'), '--state-dir', str(state_dir), '--cli', self.cli],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding='utf-8', env=env,
        )
        lock = threading.Lock()
        cond = threading.Condition(lock)
        responses = {}
        events = []
        nid = [0]

        def reader():
            for line in proc.stdout:
                if not line.strip():
                    continue
                msg = json.loads(line)
                with cond:
                    if msg.get('method') == 'event':
                        events.append(msg['params'])
                    elif 'id' in msg:
                        responses[msg['id']] = msg
                    cond.notify_all()

        threading.Thread(target=reader, daemon=True).start()

        def call(method, params, timeout=5.0):
            with cond:
                nid[0] += 1
                rid = nid[0]
            proc.stdin.write(json.dumps({'jsonrpc': '2.0', 'protocolVersion': '1', 'id': rid, 'method': method, 'params': params}) + '\n')
            proc.stdin.flush()
            with cond:
                self.assertTrue(cond.wait_for(lambda: rid in responses, timeout), f'timeout waiting for {method}')
                return responses.pop(rid)

        try:
            call('session.create', {
                'sessionId': 's-hung', 'operationId': self.op(), 'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request'},
            })
            call('session.send', {'sessionId': 's-hung', 'operationId': self.op(), 'text': 'HANG_SILENT'})
            with cond:
                self.assertTrue(cond.wait_for(lambda: any(e['type'] == 'session.activity' for e in events), 5.0))

            t0 = time.monotonic()
            int_reply = call('session.interrupt', {'sessionId': 's-hung', 'operationId': self.op()}, timeout=2.0)
            int_ms = (time.monotonic() - t0) * 1000
            self.assertIn('result', int_reply)
            self.assertLess(int_ms, 1000.0)

            t1 = time.monotonic()
            stop_reply = call('session.stop', {'sessionId': 's-hung', 'operationId': self.op()}, timeout=2.0)
            stop_ms = (time.monotonic() - t1) * 1000
            self.assertIn('result', stop_reply)
            self.assertLess(stop_ms, 1000.0)

            time.sleep(0.15)
            types = [e['type'] for e in events if e['sessionId'] == 's-hung']
            idx_fail = types.index('turn.failed')
            self.assertEqual(events[idx_fail]['errorKind'], 'interrupted')
            self.assertEqual(types[idx_fail + 1:], ['session.completed'])
        finally:
            try:
                proc.stdin.close()
            except OSError:
                pass
            proc.wait(timeout=5)

    def test_last_completed_native_turn_persisted_across_restart(self):
        s_dir = self.tmp / 'state-retire'
        events1 = []
        adapter1 = core.CodexAdapter(s_dir, cli=self.cli, emit=events1.append)
        try:
            adapter1.request('session.create', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-retire',
                'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request'},
            })
            adapter1.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-retire',
                'text': 'NORMAL_1',
            })
            wait_for(lambda: next((e for e in events1 if e['type'] == 'turn.completed' and e['turnId'] == 't1'), None))
            nt1 = adapter1.state['sessions']['s-retire'].get('lastCompletedNativeTurnId')
            self.assertTrue(nt1)
            # Simulate Turn 2 dying before turn/start returns nativeId
            with adapter1.lock:
                adapter1.state['sessions']['s-retire']['turnCounter'] = 2
                adapter1.state['sessions']['s-retire']['activeTurn'] = {'id': 't2', 'nativeId': None}
                adapter1.save()
        finally:
            adapter1.shutdown()

        events2 = []
        adapter2 = core.CodexAdapter(
            s_dir, cli=self.cli,
            env_extra={'FAKE_CODEX_SCENARIO': 'resume_stale_completed_turn', 'FAKE_CODEX_STALE_TURN_ID': nt1},
            emit=events2.append,
        )
        try:
            adapter2.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-retire',
                'text': 'TURN_3',
            })
            wait_for(lambda: next((e for e in events2 if e['type'] == 'turn.completed' and e['turnId'] == 't3'), None))
            t2_end = next((e for e in events2 if e.get('turnId') == 't2' and e['type'] in ('turn.completed', 'turn.failed')), None)
            self.assertIsNotNone(t2_end)
            self.assertEqual(t2_end['type'], 'turn.failed')
            self.assertEqual(t2_end['errorKind'], 'interrupted')
            self.assertFalse(any(e.get('turnId') == 't2' and e['type'] == 'message.completed' for e in events2))
        finally:
            adapter2.shutdown()

    def test_late_turn_start_after_stop_retires_and_interrupts_orphan(self):
        events = []
        adapter = core.CodexAdapter(
            self.tmp / 'state-late-start', cli=self.cli,
            env_extra={'FAKE_CODEX_LOG': str(self.log)},
            emit=events.append,
        )
        try:
            adapter.request('session.create', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-late',
                'cwd': str(self.cwd), 'role': 'edit',
                'permissionPolicy': {'mode': 'edit', 'exec': 'none', 'approval': 'on-request'},
            })
            adapter.request('session.send', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-late',
                'text': 'HANG_TURN_START',
            })
            wait_for(lambda: 's-late' in adapter.turns)
            time.sleep(0.05)
            adapter.request('session.stop', {
                'protocolVersion': '1', 'operationId': self.op(), 'sessionId': 's-late',
            })
            self.assertIsNone(adapter.turns.get('s-late'))
            late_id = wait_for(lambda: adapter.state['sessions']['s-late'].get('lastCompletedNativeTurnId'), timeout=3.0)
            self.assertIn(late_id, adapter.retired_native_turns.get('s-late', set()))
            interrupts = wait_for(
                lambda: [c['params'] for c in self.read_native_calls() if c['method'] == 'turn/interrupt' and c['params'].get('turnId') == late_id],
                timeout=3.0,
            )
            self.assertEqual(interrupts[0]['turnId'], late_id)
        finally:
            adapter.shutdown()


if __name__ == '__main__':
    unittest.main(verbosity=2)
