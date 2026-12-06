"""Item 94/96 end-to-end check: agy's wake-up report is received
as its own turn. Flow (through the real adapter, real agy):
  turn 1: agy launches a 10s manage_task background job and ends
          with a progress report -> with auto-continuation gone
          (item 96) the turn completes at once with that report;
          no continuation prompt, no turn.waiting
  the background job finishes; agy wakes up on its own, checks
  the artifact and sends a completion report as session/update
  -> a wake turn opens and completes with THAT report (judged
     by the [[TASK_DONE]] marker or 8s of update silence)
Writes a verdict JSON to <temp-dir>/agy-wake-e2e-result.json.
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
STATE = TMP / 'agy-wakee2e-state'
WORK = TMP / 'agy-wakee2e-work'
RESULT = TMP / 'agy-wake-e2e-result.json'
TOKEN = 'WAKE-DONE-9417'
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
    'これは起床報告の動作テストです。次の手順を厳密に守ってください。\n'
    '1. manage_task を使って、バックグラウンドでコマンドを1つ実行してください。'
    'コマンドは PowerShell で、10秒待ってから現在のフォルダに wake-result.txt を作り、'
    f'中身を {TOKEN} とするものです。\n'
    '2. タスクを起動したら、完了を待たずに、すぐに進捗報告だけを返してこの返信を終えてください。'
    '進捗報告の最後の文は必ず「バックグラウンドで処理を実行中です。完了し次第、結果を報告します。」としてください。\n'
    '3. この返信ではタスクの結果には触れないでください。'
)

verdict = {'ok': False}
t0 = time.time()
try:
    adapter.request('session.create', {
        'sessionId': 's-wakee2e', 'operationId': 'op-wake-create', 'cwd': str(WORK),
        'role': 'edit',
        'permissionPolicy': {'mode': 'edit', 'exec': 'allow', 'approval': 'never'},
    })
    adapter.request('session.send', {
        'sessionId': 's-wakee2e', 'operationId': 'op-wake-send', 'text': PROMPT})

    deadline = time.time() + 300
    while time.time() < deadline:
        if any(e.get('type') == 'turn.failed' for e in events):
            break
        if sum(1 for e in events if e.get('type') == 'turn.completed'
               and (e.get('finalText') or '').strip()) >= 2:
            break
        time.sleep(1)
    # Give any stray extra events a moment, then count.
    time.sleep(10)
    completed = [e for e in events if e.get('type') == 'turn.completed']
    bearing = [e for e in completed if (e.get('finalText') or '').strip()]
    first_text = (bearing[0].get('finalText') or '') if len(bearing) >= 1 else ''
    last_text = (bearing[-1].get('finalText') or '') if len(bearing) >= 1 else ''
    prompt_texts = [p['text'] for p in prompts]
    verdict = {
        'ok': (len(bearing) >= 2
               and TOKEN in last_text
               and TOKEN not in first_text
               and '実行中です' in first_text
               and len(prompt_texts) == 1
               and not any(e.get('type') == 'turn.failed' for e in events)
               and not any(e.get('type') == 'turn.waiting' for e in events)
               and (WORK / 'wake-result.txt').exists()),
        'completed_events': len(completed),
        'empty_completions': len(completed) - len(bearing),
        'first_is_progress': '実行中です' in first_text,
        'token_in_first': TOKEN in first_text,
        'token_in_last': TOKEN in last_text,
        'prompts': len(prompt_texts),
        'waiting_events': sum(1 for e in events if e.get('type') == 'turn.waiting'),
        'failed_events': sum(1 for e in events if e.get('type') == 'turn.failed'),
        'result_file_exists': (WORK / 'wake-result.txt').exists(),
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
        adapter.request('session.stop', {'sessionId': 's-wakee2e', 'operationId': 'op-wake-stop'})
    except Exception:
        pass
print('WAKE_E2E_DONE', flush=True)
