"""Regression guards for item 96: the adapter never continues a
turn on its own. Run: python test_no_continuation.py
Exercises the production code in ../core.py directly.

The auto-continuation machinery (items 89-95: continuation
prompts, waits, cancel_wait, carry-over, sentence heuristics)
was removed on the user's call 2026-11-22. Completion of an
asynchronous report is judged only by the [[TASK_DONE]] marker
or by WAKE_IDLE_SEC of update silence in the wake turn. These
checks fail if the continuation machinery ever creeps back.
"""
import os
import sys

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), '..'))
import core  # noqa: E402

# --- the continuation machinery is gone ---
for name in ('CONTINUATION_PROMPT', 'CONTINUATION_MAX', 'CONTINUATION_DELAYS_SEC',
             'CONTINUATION_DELAY_CAP_SEC'):
    assert not hasattr(core, name), f'{name} is back'
for name in ('_segment_needs_continuation', '_sentence_says_continue',
             '_try_cancel_wait', '_continuation_delay', '_last_sentence_candidates'):
    assert not hasattr(core.AntigravityAdapter, name), f'{name} is back'
print('ok: no continuation constants or helpers')

# --- TurnState carries no wait / carry / segment state ---
t = core.TurnState('t-test')
for attr in ('waiting', 'wait_id', 'wait_cancelled', 'carry_bgtask',
             'segment_subagent', 'segment_bgtask', 'segment_tools', 'wake_active'):
    assert not hasattr(t, attr), f'TurnState.{attr} is back'
assert t.wake is False and t.last_update_at == 0.0
print('ok: TurnState has no continuation state')

# --- the marker contract: only a trailing marker counts ---
assert core._MARKER_END_RE.search('報告です。\n[[TASK_DONE]]')
assert core._MARKER_END_RE.search('報告です [[TASK_DONE]] ')
assert not core._MARKER_END_RE.search('記法の例：[[TASK_DONE]]。続きがあります')
assert core._MARKER_END_RE.sub('', '報告です。\n[[TASK_DONE]]').strip() == '報告です。'
print('ok: marker matches only at the end and strips cleanly')

# --- the planted instruction names background-task reports ---
assert 'バックグラウンドタスクの完了報告' in core._MARKER_INSTRUCTION
assert core.TASK_DONE_MARKER in core._MARKER_INSTRUCTION
print('ok: marker instruction covers background-task completion reports')

print('ALL PASS')
