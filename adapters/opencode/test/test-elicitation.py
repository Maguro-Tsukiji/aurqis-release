#!/usr/bin/env python3
"""Elicitation bridge test: the adapter must surface an ACP
elicitation/create as a kind='question' approval card and return the
user's pick as the elicitation content. Covers three paths:
answer / cancel choice / timeout.

Usage: test-elicitation.py <adapter_dir>
"""
import sys
import tempfile
import threading
import time
from pathlib import Path

adapter_dir = sys.argv[1]
sys.path.insert(0, adapter_dir)

from core import OpencodeAdapter, ELICIT_CANCEL_CHOICE  # noqa: E402

FAKE = str(Path(__file__).parent / 'fake-opencode-elicit.py')
failures = []


def run_scenario(name, timeout_sec, respond_with, expect_snippet):
    events = []
    adapter = OpencodeAdapter(tempfile.mkdtemp(prefix='oc-elicit-'), cli=FAKE,
                              approval_timeout_sec=timeout_sec,
                              emit=lambda e: events.append(e))
    sid = f'elicit-{name}'
    adapter.request('session.create', {
        'protocolVersion': '1', 'operationId': f'op-c-{name}', 'sessionId': sid,
        'cwd': tempfile.gettempdir(), 'role': 'edit',
        'permissionPolicy': {'mode': 'edit', 'approval': 'never', 'exec': 'allow'}})
    adapter.request('session.send', {
        'protocolVersion': '1', 'operationId': f'op-s-{name}',
        'sessionId': sid, 'text': 'ASK me something'})

    def wait_for(pred, timeout=15):
        end = time.time() + timeout
        while time.time() < end:
            for e in events:
                if pred(e):
                    return e
            time.sleep(0.05)
        return None

    card = wait_for(lambda e: e.get('type') == 'approval.requested'
                    and e.get('kind') == 'question')
    if card is None:
        failures.append(f'{name}: no question card emitted')
        return
    if respond_with is not None:
        if card.get('choices') != ['red', 'blue', ELICIT_CANCEL_CHOICE]:
            failures.append(f'{name}: unexpected choices {card.get("choices")}')
            return
        adapter.request('approval.respond', {
            'protocolVersion': '1', 'operationId': f'op-r-{name}',
            'approvalId': card['approvalId'], 'decision': respond_with})
    done = wait_for(lambda e: e.get('type') == 'turn.completed', timeout=20)
    if done is None:
        failures.append(f'{name}: turn never completed')
        return
    final = done.get('finalText') or ''
    if expect_snippet not in final:
        failures.append(f'{name}: final text {final!r} lacks {expect_snippet!r}')
        return
    print(f'{name}: OK ({final})')


run_scenario('answer', 60, 'blue', '"action": "accept"')
run_scenario('answer-content', 60, 'red', '"color": "red"')
run_scenario('cancel-choice', 60, ELICIT_CANCEL_CHOICE, '"action": "cancel"')
run_scenario('timeout', 1, None, '"action": "cancel"')

if failures:
    for f in failures:
        print('FAIL:', f)
    sys.exit(1)
print('PASS')
