"""Item 95/96 end-to-end check: the [[TASK_DONE]] completion
marker in the no-continuation model. Flow (real adapter, real
agy): the adapter appends the marker instruction to the
session's first prompt on its own -- the prompt below never
mentions it.
  turn 1: agy launches a 10s manage_task background job and ends
          with a progress report -> the turn completes at once
          with that report (no continuation, no waiting)
  the job finishes; agy wakes and sends its final report as a
  wake turn. If agy follows the planted instruction the report
  ends with [[TASK_DONE]]: the wake turn then closes at once
  and the delivered text carries no marker. Whether the marker
  was used is recorded (marker_in_deltas); the run is correct
  either way, because 8s of silence is the fallback judgement.
Writes a verdict JSON to <temp-dir>/agy-marker-e2e-result.json.
Runs in the interactive desktop session.
"""
import json
import shutil
import sys
import tempfile
import threading
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
import core  # noqa: E402
from cli_locate import resolve_cli  # noqa: E402

TMP = Path(tempfile.gettempdir())
STATE = TMP / 'agy-markere2e-state'
WORK = TMP / 'agy-markere2e-work'
RESULT = TMP / 'agy-marker-e2e-result.json'
TOKEN = 'MARKER-DONE-9522'
MARKER = '[[TASK_DONE]]'
for d in (STATE, WORK):
    if d.exists():
        shutil.rmtree(d)
    d.mkdir(parents=True)

events = []
prompts = []
_orig_request = core.AcpProcess.request


def counting_request(self, method, params, timeout=None):
    if method == 'session/prompt':
        text = ''
        try:
            text = (params.get('prompt') or [{}])[0].get('text', '')
        except Exception:
            pass
        prompts.append({'at': time.time(), 'text': text})
    return _orig_request(self, method, params, timeout=timeout)


core.AcpProcess.request = counting_request

adapter = core.AntigravityAdapter(str(STATE), cli=resolve_cli('agy'),
                                  emit=lambda ev: events.append(ev))
done = threading.Event()


def auto_approve():
    seen = set()
    while not done.is_set():
        for ev in list(events):
            if ev.get('type') == 'approval.requested' and ev.get('approvalId') not in seen:
                seen.add(ev.get('approvalId'))
                try:
                    adapter.request('approval.respond', {
                        'approvalId': ev.get('approvalId'),
                        'operationId': f"op-appr-{ev.get('approvalId')}",
                        'decision': 'allow'})
                except Exception as e:
                    print('approve failed:', e, flush=True)
        time.sleep(1)


threading.Thread(target=auto_approve, daemon=True).start()

PROMPT = (
    'これは完了マーカーの動作テストです。次の手順を厳密に守ってください。\n'
    '1. manage_task を使って、バックグラウンドでコマンドを1つ実行してください。'
    'コマンドは PowerShell で、10秒待ってから現在のフォルダに marker-result.txt を作り、'
    f'中身を {TOKEN} とするものです。\n'
    '2. タスクを起動したら、完了を待たずに、すぐに進捗報告だけを返してこの返信を終えてください。'
    '進捗報告の最後の文は必ず「バックグラウンドで処理を実行中です。完了し次第、結果を報告します。」としてください。\n'
    '3. この返信ではタスクの結果には触れないでください。'
)

verdict = {'ok': False}
t0 = time.time()
try:
    adapter.request('session.create', {
        'sessionId': 's-markere2e', 'operationId': 'op-marker-create', 'cwd': str(WORK),
        'role': 'edit',
        'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'},
    })
    adapter.request('session.send', {
        'sessionId': 's-markere2e', 'operationId': 'op-marker-send', 'text': PROMPT})

    deadline = time.time() + 300
    while time.time() < deadline:
        if any(e.get('type') == 'turn.failed' for e in events):
            break
        if sum(1 for e in events if e.get('type') == 'turn.completed'
               and (e.get('finalText') or '').strip()) >= 2:
            break
        time.sleep(1)
    time.sleep(10)
    completed = [e for e in events if e.get('type') == 'turn.completed']
    bearing = [e for e in completed if (e.get('finalText') or '').strip()]
    first_text = (bearing[0].get('finalText') or '') if len(bearing) >= 1 else ''
    last_text = (bearing[-1].get('finalText') or '') if len(bearing) >= 1 else ''
    prompt_texts = [p['text'] for p in prompts]
    delta_texts = [e.get('text', '') for e in events if e.get('type') == 'message.delta']
    verdict = {
        'ok': (len(bearing) >= 2
               and TOKEN in last_text
               and MARKER not in first_text and MARKER not in last_text
               and len(prompt_texts) == 1
               and not any(e.get('type') == 'turn.failed' for e in events)
               and not any(e.get('type') == 'turn.waiting' for e in events)
               and (WORK / 'marker-result.txt').exists()),
        'completed_events': len(completed),
        'empty_completions': len(completed) - len(bearing),
        'token_in_last': TOKEN in last_text,
        'marker_in_final': MARKER in first_text or MARKER in last_text,
        'marker_in_deltas': any(MARKER in t for t in delta_texts),
        'instruction_appended': bool(prompt_texts) and MARKER in prompt_texts[0],
        'prompts': len(prompt_texts),
        'waiting_events': sum(1 for e in events if e.get('type') == 'turn.waiting'),
        'failed_events': sum(1 for e in events if e.get('type') == 'turn.failed'),
        'result_file_exists': (WORK / 'marker-result.txt').exists(),
        'elapsed_sec': round(time.time() - t0, 1),
    }
except Exception as e:
    verdict = {'ok': False, 'error': str(e), 'prompts': len(prompts),
               'elapsed_sec': round(time.time() - t0, 1)}
finally:
    done.set()
    RESULT.write_text(json.dumps(verdict, ensure_ascii=False, indent=1), encoding='utf-8')
    print(json.dumps(verdict, ensure_ascii=False), flush=True)
    try:
        adapter.request('session.stop', {'sessionId': 's-markere2e', 'operationId': 'op-marker-stop'})
    except Exception:
        pass
print('MARKER_E2E_DONE', flush=True)
