"""Wake-up probe: does `agy acp` send anything after end_turn when
a manage_task background job finishes?

Raw ACP client (no adapter turn machinery): every stdout line is
logged with a timestamp to <temp-dir>/agy-wake-raw.jsonl. After the
prompt response (end_turn) arrives, reading continues for
OBSERVE_SEC; the verdict JSON records whether any session/update
(or any other message) arrived after end_turn, and when the
background job's artifact file appeared.
Runs in the interactive desktop session (AgyWake task).
"""
import json
import os
import shutil
import subprocess
import tempfile
import threading
import time
from pathlib import Path

CLI = os.environ.get('AGY_CLI') or shutil.which('agy') or 'agy'
TMP = Path(tempfile.gettempdir())
WORK = TMP / 'agy-wake-work'
RAW = TMP / 'agy-wake-raw.jsonl'
RESULT = TMP / 'agy-wake-result.json'
TOKEN = 'WAKE-DONE'
OBSERVE_SEC = 300

if WORK.exists():
    shutil.rmtree(WORK)
WORK.mkdir(parents=True)
for p in (RAW, RESULT):
    if p.exists():
        p.unlink()

t0 = time.time()
raw_lock = threading.Lock()


def log_raw(direction, line):
    with raw_lock:
        with RAW.open('a', encoding='utf-8') as f:
            f.write(json.dumps({'t': round(time.time() - t0, 2), 'dir': direction,
                                'line': line[:2000]}, ensure_ascii=False) + '\n')


proc = subprocess.Popen([CLI, 'acp'], cwd=str(WORK), stdin=subprocess.PIPE,
                        stdout=subprocess.PIPE,
                        stderr=open(TMP / 'agy-wake-stderr.log', 'w', encoding='utf-8'),
                        text=True, encoding='utf-8', bufsize=1)
responses = {}
notifications = []
end_turn_at = []


def send_raw(obj):
    line = json.dumps(obj, ensure_ascii=False)
    log_raw('out', line)
    proc.stdin.write(line + '\n')
    proc.stdin.flush()


def reader():
    for line in proc.stdout:
        line = line.strip()
        if not line:
            continue
        log_raw('in', line)
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if 'id' in msg and ('result' in msg or 'error' in msg):
            responses[msg['id']] = (time.time(), msg)
        elif 'method' in msg and 'id' in msg:
            # A request FROM agy (e.g. session/request_permission):
            # auto-allow so tool calls never stall the probe.
            if msg['method'] == 'session/request_permission':
                opts = ((msg.get('params') or {}).get('options') or [])
                pick = None
                for o in opts:
                    if 'allow' in str(o.get('kind', '')).lower() or 'allow' in str(o.get('optionId', '')).lower():
                        pick = o.get('optionId')
                        break
                if pick is None and opts:
                    pick = opts[0].get('optionId')
                send_raw({'jsonrpc': '2.0', 'id': msg['id'],
                          'result': {'outcome': {'outcome': 'selected', 'optionId': pick}}})
            else:
                send_raw({'jsonrpc': '2.0', 'id': msg['id'], 'result': {}})
        elif 'method' in msg:
            notifications.append((time.time(), msg))


threading.Thread(target=reader, daemon=True).start()

_next = [0]


def request(method, params, timeout=120):
    _next[0] += 1
    mid = _next[0]
    send_raw({'jsonrpc': '2.0', 'id': mid, 'method': method, 'params': params})
    deadline = time.time() + timeout
    while time.time() < deadline:
        if mid in responses:
            return responses[mid][1]
        if proc.poll() is not None:
            raise RuntimeError(f'agy exited code={proc.poll()}')
        time.sleep(0.2)
    raise RuntimeError(f'timeout: {method}')


verdict = {'ok': False}
try:
    request('initialize', {'protocolVersion': 1, 'clientCapabilities': {},
                           'clientInfo': {'name': 'wake-probe', 'version': '0'}}, timeout=60)
    new = request('session/new', {'cwd': str(WORK), 'mcpServers': []}, timeout=60)
    acp_id = (new.get('result') or {}).get('sessionId')
    prompt = (
        'これは動作テストです。次の手順を厳密に守ってください。\n'
        '1. manage_task を使って、バックグラウンドでコマンドを1つ実行してください。'
        'コマンドは PowerShell で、30秒待ってから現在のフォルダに wake-result.txt を作り、'
        f'中身を {TOKEN} とするものです。\n'
        '2. タスクを起動したら、完了を待たずに、すぐに進捗報告だけを返してこの返信を終えてください。'
        '進捗報告の最後の文は必ず「バックグラウンドで処理を実行中です。完了し次第、結果を報告します。」としてください。'
    )
    resp = request('session/prompt', {
        'sessionId': acp_id,
        'prompt': [{'type': 'text', 'text': prompt}],
    }, timeout=300)
    end_turn_at.append(time.time())
    stop_reason = ((resp.get('result') or {}).get('stopReason') or str(resp)[:100])

    artifact_at = None
    deadline = time.time() + OBSERVE_SEC
    while time.time() < deadline:
        if artifact_at is None and (WORK / 'wake-result.txt').exists():
            artifact_at = time.time()
        time.sleep(1)

    after = [(t, m) for (t, m) in notifications if end_turn_at and t > end_turn_at[0]]
    updates_after = [m for (t, m) in after if m.get('method') == 'session/update']
    verdict = {
        'ok': True,
        'stop_reason': stop_reason,
        'end_turn_at_sec': round(end_turn_at[0] - t0, 1) if end_turn_at else None,
        'artifact_at_sec': round(artifact_at - t0, 1) if artifact_at else None,
        'notifications_after_end_turn': len(after),
        'session_updates_after_end_turn': len(updates_after),
        'first_after_methods': [m.get('method') for (t, m) in after[:5]],
        'first_after_at_sec': round(after[0][0] - t0, 1) if after else None,
        'total_notifications': len(notifications),
    }
except Exception as e:
    verdict = {'ok': False, 'error': str(e)}
finally:
    RESULT.write_text(json.dumps(verdict, ensure_ascii=False, indent=1), encoding='utf-8')
    print(json.dumps(verdict, ensure_ascii=False), flush=True)
    try:
        proc.terminate()
    except Exception:
        pass
print('WAKE_PROBE_DONE', flush=True)
