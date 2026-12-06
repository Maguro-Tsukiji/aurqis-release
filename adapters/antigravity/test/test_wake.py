"""Unit tests for the Antigravity adapter's wake handling
(item 94). Run: python test_wake.py
Exercises the production code in ../core.py directly.

Measured behaviour being covered (agy 1.5.14, 2026-11-22 probe):
after end_turn, when a background task finishes, agy wakes up,
checks the result and sends a completion report as session/update
notifications with no prompt outstanding. The adapter must not
drop them: with no turn open it opens a wake turn; during a
continuation wait the wake content replaces the continuation.
"""
import os
import sys
import time

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import core  # noqa: E402

ADAPTER = object.__new__(core.AntigravityAdapter)
EVENTS = []
ADAPTER.emit = lambda sid, etype, turn_id=None, **kw: EVENTS.append(
    {'sessionId': sid, 'type': etype, 'turnId': turn_id, **kw})
ADAPTER.sessions = {}
ADAPTER.WAKE_IDLE_SEC = 0.4

SID = 's-wake-test'
rec = {'id': SID, 'turn': None, 'cwd': '/tmp', 'pending_approvals': {}, 'seq': 0}
ADAPTER.sessions[SID] = rec


def chunk(text):
    return {'sessionUpdate': 'agent_message_chunk',
            'content': {'type': 'text', 'text': text}}


# --- what opens a wake turn ---
assert ADAPTER._update_opens_wake(chunk('報告')) is True
assert ADAPTER._update_opens_wake(chunk('')) is False
assert ADAPTER._update_opens_wake({'sessionUpdate': 'tool_call', 'toolCallId': 'x'}) is True
assert ADAPTER._update_opens_wake({'sessionUpdate': 'tool_call_update', 'toolCallId': 'x'}) is True
assert ADAPTER._update_opens_wake({'sessionUpdate': 'usage_update', 'used': 1}) is False
print('ok: wake-opening update kinds')

# --- a usage update alone opens nothing ---
ADAPTER._on_update(SID, {'sessionUpdate': 'usage_update', 'used': 10})
assert rec['turn'] is None
print('ok: usage_update alone opens no wake turn')

# --- a message chunk with no turn open becomes a wake turn that
# closes by inactivity with the report as its message ---
ADAPTER._on_update(SID, chunk('バックグラウンドタスクが正常に完了しました。'))
assert rec['turn'] is not None and rec['turn'].wake is True
kinds = [e['type'] for e in EVENTS]
assert 'message.delta' in kinds, kinds
deadline = time.time() + 5
while time.time() < deadline and rec['turn'] is not None:
    time.sleep(0.1)
assert rec['turn'] is None, 'wake turn did not close by inactivity'
kinds = [e['type'] for e in EVENTS]
assert 'message.completed' in kinds and 'turn.completed' in kinds, kinds
completed = [e for e in EVENTS if e['type'] == 'message.completed'][0]
assert '完了しました' in completed['text']
assert not any(e['type'] == 'turn.failed' for e in EVENTS)
print('ok: wake turn streams, completes with the report, and closes')

# --- updates while a normal turn is open collect into that
# turn; no wake turn is opened (item 96) ---
EVENTS.clear()
normal = core.TurnState('t-normal')
rec['turn'] = normal
ADAPTER._on_update(SID, chunk('通常ターンの文です。'))
assert normal.wake is False
assert ''.join(normal.parts) == '通常ターンの文です。'
assert normal.last_update_at > 0
rec['turn'] = None
print('ok: updates during a normal turn collect into it, no wake opened')

# --- the completion marker (item 95) closes a wake turn at once,
# without waiting out the idle window, and is stripped from the
# delivered text ---
EVENTS.clear()
ADAPTER.WAKE_IDLE_SEC = 30
started = time.time()
ADAPTER._on_update(SID, chunk('バックグラウンドタスクが正常に完了しました。\n[[TASK_DONE]]'))
assert rec['turn'] is not None and rec['turn'].wake is True
deadline = time.time() + 5
while time.time() < deadline and rec['turn'] is not None:
    time.sleep(0.1)
elapsed = time.time() - started
assert rec['turn'] is None, 'marker wake turn did not close'
assert elapsed < 5, f'marker wake turn closed too slowly: {elapsed:.1f}s'
completed = [e for e in EVENTS if e['type'] == 'message.completed']
assert completed and '完了しました' in completed[0]['text'], completed
assert 'TASK_DONE' not in completed[0]['text'], completed[0]['text']
print(f'ok: marker closes the wake turn immediately ({elapsed:.1f}s) and is stripped')

# --- a text-less wake (tool activity only) is still arriving:
# it outlives WAKE_IDLE_SEC and closes once text has settled ---
EVENTS.clear()
ADAPTER.WAKE_IDLE_SEC = 0.4
ADAPTER.WAKE_OPEN_IDLE_SEC = 30
ADAPTER._on_update(SID, {'sessionUpdate': 'tool_call', 'toolCallId': 'tc-1', 'title': 'manage_task'})
assert rec['turn'] is not None and rec['turn'].wake is True
time.sleep(1.2)
assert rec['turn'] is not None, 'text-less wake closed too early'
ADAPTER._on_update(SID, chunk('確認が終わりました。タスクは正常に完了しました。'))
deadline = time.time() + 5
while time.time() < deadline and rec['turn'] is not None:
    time.sleep(0.1)
assert rec['turn'] is None, 'wake with settled text did not close'
completed = [e for e in EVENTS if e['type'] == 'message.completed']
assert completed and '完了しました' in completed[0]['text'], completed
print('ok: text-less wake gets the arrival window, then closes on settled text')

print('ALL PASS')
