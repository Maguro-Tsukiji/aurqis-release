"""AURQIS2 OpenAI API adapter — core.

Process-type adapter (spec: docs/aurqis2-adapter-protocol-v1.md)
that talks to the OpenAI API directly over HTTPS with an API
key. The adapter has no tools of its own; when the host grants
host tools (spec v1.7, capability `hostTools`), the model can
call them through tool.requested / tool.respond and the adapter
runs the inference loop. Conversations live in the adapter (one
history per session, persisted under the state dir), replies
stream back as message.delta events.

Auth: the API key comes from the OPENAI_API_KEY environment
variable. It is never logged, persisted, or echoed; describe
only reports whether it is present."""
from __future__ import annotations

import hashlib
import json
import os
import re
import threading
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path

PROTOCOL_VERSION = '1'
ADAPTER_ID = 'openai-api'
ADAPTER_NAME = 'OpenAI API'
ADAPTER_VERSION = '1.0.0'
KEY_ENV = 'OPENAI_API_KEY'
API_BASE = 'https://api.openai.com/v1'
HTTP_TIMEOUT_SEC = 600

EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
ROLES = ('research', 'edit', 'review', 'verify')
ROLE_TEXT = {
    'research': 'あなたは調査担当です。質問に答え、根拠とともに結論を述べてください。',
    'edit': 'あなたは実装担当です。作業は、与えられた道具の範囲で行ってください。',
    'review': 'あなたはレビュー担当です。問題点と改善案を具体的に指摘してください。',
    'verify': 'あなたは検証担当です。与えられた内容を点検し、結果を述べてください。',
}

# Fallback model list, used until the live /models listing lands
# (and when no API key is set). Refreshed from the API at startup
# whenever a key is available and cached to models-cache.json.
FALLBACK_MODELS = [
    {'id': 'gpt-6.1-sol', 'label': 'GPT-6.1 Sol', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': True},
    {'id': 'gpt-5', 'label': 'GPT-5', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': False},
    {'id': 'gpt-5-mini', 'label': 'GPT-5 mini', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': False},
    {'id': 'gpt-4.1', 'label': 'GPT-4.1', 'efforts': [], 'defaultEffort': None, 'isDefault': False},
    {'id': 'gpt-4o', 'label': 'GPT-4o', 'efforts': [], 'defaultEffort': None, 'isDefault': False},
]

def now():
    return datetime.now(timezone.utc).isoformat().replace('+00:00', 'Z')


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False).encode('utf-8')).hexdigest()


class AdapterError(Exception):
    def __init__(self, kind, detail, rpc_code=-32000):
        super().__init__(detail)
        self.kind = kind
        self.detail = detail
        self.rpc_code = rpc_code


def invalid(detail):
    return AdapterError('protocol_error', detail, -32602)


# ===== provider: HTTP + streaming =====

def api_key():
    return (os.environ.get(KEY_ENV) or '').strip()


def http_open(request):
    return urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SEC)


# The OpenAI adapter talks to the Responses API (/v1/responses):
# chat/completions refuses function tools whenever a model's
# reasoning is active (e.g. gpt-6.1-sol: "Function tools with
# reasoning_effort are not supported ... in /v1/chat/completions"),
# while the Responses API supports reasoning effort and tools
# together.

_EXCLUDE = ('embed', 'whisper', 'tts', 'audio', 'image', 'dall-e',
            'moderation', 'realtime', 'transcribe', 'search', 'sora')


def _is_chat_model(mid):
    if not mid.startswith(('gpt-', 'o1', 'o3', 'o4', 'chatgpt-')):
        return False
    return not any(x in mid for x in _EXCLUDE)


def _efforts_for(mid):
    m = re.match(r'gpt-(\d+)', mid)
    if mid.startswith(('o1', 'o3', 'o4')) or (m and int(m.group(1)) >= 5):
        return ['low', 'medium', 'high']
    return []


def fetch_models(key):
    req = urllib.request.Request(f'{API_BASE}/models',
                                 headers={'Authorization': f'Bearer {key}'})
    with http_open(req) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    ids = sorted({str(m.get('id')) for m in data.get('data') or [] if m.get('id')})
    ids = [i for i in ids if _is_chat_model(i)]
    if not ids:
        raise ValueError('empty model list')

    def rank(mid):
        m = re.match(r'gpt-(\d+)', mid)
        return (0, -int(m.group(1))) if m else (1, 0)

    ids.sort(key=lambda i: (rank(i), i))
    models = []
    for mid in ids:
        efforts = _efforts_for(mid)
        models.append({'id': mid, 'label': mid, 'efforts': efforts,
                       'defaultEffort': 'medium' if efforts else None,
                       'isDefault': False})
    models[0]['isDefault'] = True
    return models


def build_request(model, effort, system, messages, tools=None):
    """messages: history entries (user/assistant text, assistant
    tool_calls, tool results; the new user message included, last).
    tools: host tool declarations [{name, description, inputSchema}]
    or None. Returns (url, headers, body) for the Responses API."""
    items = []
    for m in messages:
        if m['role'] == 'tool':
            for r in m['results']:
                output = (r.get('output') or '') if r.get('ok') else (
                    f"Error: {r.get('error') or 'error'}")
                items.append({'type': 'function_call_output',
                              'call_id': r.get('providerId') or r['callId'],
                              'output': output})
        elif m['role'] == 'assistant' and m.get('tool_calls'):
            if m.get('text'):
                items.append({'role': 'assistant', 'content': m['text']})
            for c in m['tool_calls']:
                items.append({'type': 'function_call',
                              'call_id': c.get('providerId') or c['callId'],
                              'name': c['name'],
                              'arguments': json.dumps(c.get('args') or {},
                                                      ensure_ascii=False)})
        else:
            items.append({'role': m['role'], 'content': m['text']})
    body = {'model': model, 'input': items, 'stream': True, 'store': False}
    if system:
        body['instructions'] = system
    if tools:
        body['tools'] = [{'type': 'function', 'name': t['name'],
                          'description': t.get('description') or '',
                          'parameters': t.get('inputSchema') or {'type': 'object'}}
                         for t in tools]
    if effort and _efforts_for(model):
        body['reasoning'] = {'effort': {'low': 'low', 'medium': 'medium',
                                        'high': 'high', 'xhigh': 'xhigh',
                                        'max': 'xhigh'}[effort]}
    url = f'{API_BASE}/responses'
    headers = {'Authorization': f'Bearer {api_key()}',
               'Content-Type': 'application/json', 'Accept': 'text/event-stream'}
    return url, headers, body


class StreamParser:
    """One Responses API stream: feed raw lines, get text deltas
    back. Function calls are assembled from output_item /
    function_call_arguments events and finalized into
    self.tool_calls ({'name', 'args', 'providerId'}) when the
    response completes."""

    def __init__(self):
        self.usage = None
        self.error = None
        self._done_calls = []
        self._tc = {}

    @property
    def tool_calls(self):
        self._finish_tools()
        return self._done_calls

    def _finish_tools(self):
        for slot in self._tc.values():
            if not slot['name']:
                continue
            try:
                args = json.loads(slot['args']) if slot['args'] else {}
            except ValueError:
                args = {}
            self._done_calls.append({'name': slot['name'], 'args': args,
                                     'providerId': slot['call_id'] or None})
        self._tc = {}

    def feed(self, line):
        if not line.startswith('data:'):
            return []
        payload = line[5:].strip()
        if payload == '[DONE]':
            self._finish_tools()
            return []
        try:
            data = json.loads(payload)
        except ValueError:
            return []
        t = data.get('type') or ''
        if t == 'response.output_text.delta':
            delta = data.get('delta') or ''
            return [delta] if delta else []
        if t == 'response.output_item.added':
            item = data.get('item') or {}
            if item.get('type') == 'function_call':
                key = item.get('id') or item.get('call_id') or ''
                self._tc[key] = {'call_id': item.get('call_id') or '',
                                 'name': item.get('name') or '',
                                 'args': item.get('arguments') or ''}
            return []
        if t == 'response.function_call_arguments.delta':
            slot = self._tc.get(data.get('item_id') or '')
            if slot is not None:
                slot['args'] += data.get('delta') or ''
            return []
        if t == 'response.output_item.done':
            item = data.get('item') or {}
            if item.get('type') == 'function_call':
                key = item.get('id') or item.get('call_id') or ''
                slot = self._tc.get(key)
                if slot is not None:
                    if item.get('arguments'):
                        slot['args'] = item['arguments']
                    if item.get('name'):
                        slot['name'] = item['name']
                    if item.get('call_id'):
                        slot['call_id'] = item['call_id']
            return []
        if t == 'response.completed':
            usage = (data.get('response') or {}).get('usage') or {}
            if usage:
                details = usage.get('input_tokens_details') or {}
                self.usage = {
                    'inputTokens': int(usage.get('input_tokens') or 0),
                    'outputTokens': int(usage.get('output_tokens') or 0),
                    'cacheReadTokens': int(details.get('cached_tokens') or 0),
                    'cacheCreateTokens': 0,
                }
            self._finish_tools()
            return []
        if t in ('response.failed', 'response.incomplete', 'error'):
            err = (data.get('response') or {}).get('error') or data.get('error') or {}
            code = str(err.get('code') or data.get('code') or '')
            kind = 'rate_limited' if 'rate' in code else 'unknown'
            self.error = (kind, str(err.get('message') or data.get('message')
                                    or 'stream error')[:300])
            return []
        return []


def classify_http(status, body_text):
    if status in (401, 403):
        return 'auth_expired'
    if status == 429:
        return 'rate_limited'
    if status == 404:
        return 'not_found'
    if status == 400:
        return 'protocol_error'
    return 'unknown'


def drop_thinking(body):
    """If the provider rejected the reasoning config, drop it so
    the skeleton can retry once without it."""
    if 'reasoning' in body:
        del body['reasoning']
        return True
    return False

# ===== end provider =====


# ---------- Decision-adapter history compaction ----------
# This adapter owns its conversation histories, and a long session
# re-sends the whole history on every turn. When a history grows
# past COMPACT_TRIGGER_CHARS, the configured decision adapter (any
# system-one backend — Jev, Clef, ...; the host injects
# AURQIS2_DECISION_URL / MODEL / KEY at spawn when this adapter's
# manifest declares usesDecision) scores the older tool calls:
# should the call stay, and should its result stay verbatim? Kept
# content is never rewritten. A dropped result is truncated to its
# head plus a note; a dropped call disappears with its result.
# Text entries are never touched, entries carrying provider
# blocks (thinking / tool_use) are skipped, and any failure — no
# endpoint configured, judge error, malformed answer — leaves the
# history exactly as it was.
COMPACT_TRIGGER_CHARS = 120_000
COMPACT_PIN_RECENT = 6
COMPACT_MAX_CANDIDATES = 30
COMPACT_KEEP_THRESHOLD = 0.5
COMPACT_TRUNCATE_HEAD = 300


def _decision_env():
    url = (os.environ.get('AURQIS2_DECISION_URL') or '').strip()
    key = (os.environ.get('AURQIS2_DECISION_KEY') or '').strip()
    model = (os.environ.get('AURQIS2_DECISION_MODEL') or '').strip() or 'jev-latest'
    if not url or not key:
        return None
    return url, model, key


def _decision_ask(state, questions):
    """questions: [(name, proposition)] -> {name: noul | None}.
    Raises on any transport or shape failure."""
    env = _decision_env()
    if env is None:
        raise ValueError('no decision adapter configured')
    url, model, key = env
    qs = {name: {'type': 'noul', 'instructions': text} for name, text in questions}
    body = json.dumps({'model': model, 'state': state, 'questions': qs}).encode('utf-8')
    req = urllib.request.Request(url, data=body, headers={
        'Authorization': f'Bearer {key}', 'Content-Type': 'application/json'})
    with urllib.request.urlopen(req, timeout=30) as resp:
        parsed = json.loads(resp.read().decode('utf-8'))
    answers = parsed.get('answers') or (parsed.get('result') or {}).get('answers') or {}
    out = {}
    for name, a in answers.items():
        if isinstance(a, dict):
            out[name] = a.get('noul')
    return out


def _history_chars(history):
    total = 0
    for m in history:
        total += len(m.get('text') or '')
        for c in m.get('tool_calls') or []:
            total += len(json.dumps(c.get('args') or {}, ensure_ascii=False)) + len(c.get('name') or '')
        for r in m.get('results') or []:
            total += len(r.get('output') or '') + len(r.get('error') or '')
    return total


def _compact_state(history, candidates):
    """Render the conversation for the judge: texts clipped, tool
    results replaced by size notes, candidates labelled t0..tN."""
    cand_ids = {id(c): i for i, (_, c) in enumerate(candidates)}
    lines = ['以下は AI エージェントの作業セッションの履歴です。']
    goal = ''
    for m in history:
        if m.get('role') == 'user' and m.get('text'):
            goal = m['text']
    if goal:
        lines.append(f'直近の利用者の依頼: {goal[:300]}')
    for m in history:
        if m.get('text'):
            lines.append(f"{m.get('role')}: {m['text'][:200]}")
        for c in m.get('tool_calls') or []:
            args = json.dumps(c.get('args') or {}, ensure_ascii=False)
            label = f" [t{cand_ids[id(c)]}]" if id(c) in cand_ids else ''
            lines.append(f"assistant がツール {c.get('name')} を呼んだ{label}（引数: {args[:120]}）")
        for r in m.get('results') or []:
            out = r.get('output') or r.get('error') or ''
            lines.append(f"tool result ({r.get('name')}): {'ok' if r.get('ok') else 'error'}, {len(out)} chars (omitted)")
    return '\n'.join(lines)


def compact_history(history, ask=_decision_ask):
    """Prune stale tool calls from a history. Returns
    (new_history, stats); the original list object when nothing
    changed. `ask` is injectable for tests."""
    candidates = []  # (entry, call)
    n = len(history)
    for idx, m in enumerate(history):
        if idx == 0 or idx >= n - COMPACT_PIN_RECENT:
            continue
        if m.get('blocks'):
            continue
        for c in m.get('tool_calls') or []:
            candidates.append((m, c))
    candidates = candidates[:COMPACT_MAX_CANDIDATES]
    if not candidates:
        return history, {'candidates': 0, 'dropped': 0, 'truncated': 0}
    state = _compact_state(history, candidates)
    questions = []
    for i, (_, c) in enumerate(candidates):
        questions.append((f'kc{i}', f'命題：ツール呼び出し t{i}（{c.get("name")}）が行われたという事実とその引数は、このセッションの今後の作業にまだ必要である。'))
        questions.append((f'kr{i}', f'命題：ツール呼び出し t{i}（{c.get("name")}）の結果の全文は、このセッションの今後の作業にまだ必要であり、ツールを再実行しても代替できない。'))
    answers = ask(state, questions)
    drop_calls = set()
    truncate_results = set()
    for i, (_, c) in enumerate(candidates):
        keep_result = answers.get(f'kr{i}')
        keep_call = answers.get(f'kc{i}')
        if keep_result is not None and keep_result >= COMPACT_KEEP_THRESHOLD:
            continue
        if keep_call is not None and keep_call >= COMPACT_KEEP_THRESHOLD:
            truncate_results.add(c.get('callId'))
        elif keep_call is None and keep_result is None:
            continue  # unjudged: keep (fail-open per item)
        else:
            drop_calls.add(c.get('callId'))
    if not drop_calls and not truncate_results:
        return history, {'candidates': len(candidates), 'dropped': 0, 'truncated': 0}
    new_history = []
    for m in history:
        m2 = dict(m)
        if m2.get('tool_calls'):
            kept_calls = [c for c in m2['tool_calls'] if c.get('callId') not in drop_calls]
            m2['tool_calls'] = kept_calls
            if not kept_calls and not m2.get('text'):
                continue  # the entry held only dropped calls
        if m2.get('results'):
            kept_results = []
            for r in m2['results']:
                if r.get('callId') in drop_calls:
                    continue
                r2 = r
                if r.get('callId') in truncate_results and r.get('output') and len(r['output']) > COMPACT_TRUNCATE_HEAD:
                    r2 = dict(r)
                    r2['output'] = r['output'][:COMPACT_TRUNCATE_HEAD] + '\n（…結果の残りは履歴圧縮で省略されました。必要ならツールを再実行してください）'
                kept_results.append(r2)
            if not kept_results:
                continue  # tool entry whose results all dropped
            m2['results'] = kept_results
        new_history.append(m2)
    return new_history, {'candidates': len(candidates), 'dropped': len(drop_calls), 'truncated': len(truncate_results)}


NO_REPLY_NOTE_CAP = 240
NO_REPLY_MERGE_LIMIT = 5


def _is_no_reply_pair(history, idx):
    """True when history[idx] is a non-initial plain user turn whose assistant
    reply is purely `[[no-reply]]` with no tool calls."""
    if idx <= 0 or idx + 1 >= len(history):
        return False
    u = history[idx]
    a = history[idx + 1]
    if u.get('role') != 'user' or a.get('role') != 'assistant':
        return False
    if a.get('tool_calls') or a.get('blocks'):
        return False
    return (a.get('text') or '').strip() == '[[no-reply]]'


def _summarize_no_reply_user_text(text):
    """Extract a compact one-line digest from a board notification text."""
    lines = []
    for raw in (text or '').splitlines():
        s = raw.strip()
        if not s:
            continue
        if s.startswith('[既読スレッド更新]'):
            continue
        if (s.startswith('【新着】') or s.startswith('―― ')
                or s.startswith('[Role状況]') or s.startswith('[連携タグ]')
                or s.startswith('[レビュー状況]')):
            continue
        if ('[[no-reply]]' in s or 'このスレッドの全文' in s
                or s.startswith('【重要】Role が未決定')):
            continue
        lines.append(s[2:].strip() if s.startswith('- ') else s)
    joined = ' / '.join(lines).strip() or ' '.join((text or '').split())
    if len(joined) > NO_REPLY_NOTE_CAP:
        joined = joined[:NO_REPLY_NOTE_CAP] + '…'
    return joined


def compact_no_reply_history(history):
    """Compress non-initial `user -> [[no-reply]]` turns and merge consecutive
    no-reply turns into a single compact seen-updates pair while preserving
    strict user/assistant turn alternation and index 0's thread context."""
    out = []
    i = 0
    n = len(history)
    changed = False
    while i < n:
        if not _is_no_reply_pair(history, i):
            out.append(history[i])
            i += 1
            continue
        notes = []
        run_len = 0
        while i < n and _is_no_reply_pair(history, i):
            u_text = history[i].get('text') or ''
            if u_text.startswith('[既読スレッド更新]\n'):
                for line in u_text.splitlines()[1:]:
                    s = line.strip()
                    if s.startswith('- '):
                        notes.append(s[2:].strip())
            else:
                note = _summarize_no_reply_user_text(u_text)
                if note:
                    notes.append(note)
                changed = True
            run_len += 1
            i += 2
        if run_len > 1:
            changed = True
        kept = notes[-NO_REPLY_MERGE_LIMIT:]
        if len(notes) > NO_REPLY_MERGE_LIMIT:
            changed = True
        merged_text = ('[既読スレッド更新]\n' + '\n'.join(f'- {item}' for item in kept)
                       if kept else '[既読スレッド更新]')
        out.append({'role': 'user', 'text': merged_text})
        out.append({'role': 'assistant', 'text': '[[no-reply]]'})
    return out if changed else history


TOOL_WAIT_TIMEOUT_SEC = 300
MAX_TOOL_ROUNDS = 25


class TurnState:
    def __init__(self, turn_id):
        self.turn_id = turn_id
        self.parts = []
        self.finished = False
        self.lock = threading.Lock()
        self.cancel_requested = False
        self.response = None
        self.usage = None
        # callId -> {'event': threading.Event, 'result': dict|None}
        self.waits = {}
        self.call_seq = 0


class Adapter:
    def __init__(self, state_dir, emit=None):
        self.state_dir = Path(state_dir)
        self.state_dir.mkdir(parents=True, exist_ok=True)
        (self.state_dir / 'events').mkdir(exist_ok=True)
        self._emit_cb = emit or (lambda event: None)
        self._lock = threading.RLock()
        self.sessions = {}
        self.ops = {}
        self._models = None
        self._load_state()

    # ---------- state ----------

    def _state_path(self):
        return self.state_dir / 'sessions.json'

    def _load_state(self):
        try:
            data = json.loads(self._state_path().read_text(encoding='utf-8'))
        except (OSError, ValueError):
            return
        for sid, rec in (data.get('sessions') or {}).items():
            rec['turn'] = None
            rec['ended'] = bool(rec.get('ended'))
            self.sessions[sid] = rec
        self.ops = data.get('ops') or {}

    def save(self):
        with self._lock:
            keep = ('id', 'cwd', 'role', 'model', 'effort', 'system',
                    'tools', 'history', 'seq', 'ended', 'turn_seq')
            data = {'sessions': {sid: {k: rec.get(k) for k in keep}
                                 for sid, rec in self.sessions.items()},
                    'ops': self.ops}
            tmp = self._state_path().with_suffix('.tmp')
            try:
                tmp.write_text(json.dumps(data, ensure_ascii=False), encoding='utf-8')
                tmp.replace(self._state_path())
            except OSError:
                pass

    def shutdown(self):
        self.save()

    # ---------- events ----------

    def events_path(self, session_id):
        safe = re.sub(r'[^A-Za-z0-9._-]', '_', session_id)
        return self.state_dir / 'events' / f'{safe}.jsonl'

    def emit(self, session_id, event_type, turn_id=None, **fields):
        rec = self.sessions.get(session_id)
        if rec is None:
            return
        with self._lock:
            rec['seq'] = int(rec.get('seq') or 0) + 1
            event = {'type': event_type, 'sessionId': session_id, 'seq': rec['seq'],
                     'protocolVersion': PROTOCOL_VERSION, 'at': now(), **fields}
            if turn_id:
                event['turnId'] = turn_id
            try:
                with self.events_path(session_id).open('a', encoding='utf-8') as f:
                    f.write(json.dumps(event, ensure_ascii=False) + '\n')
            except OSError:
                pass
        self._emit_cb(event)

    def replay(self, params):
        session_id = params.get('sessionId')
        from_seq = int(params.get('fromSeq') or 0)
        path = self.events_path(session_id) if session_id else None
        if not path or not path.is_file():
            raise AdapterError('not_found', f'no retained events for session {session_id}')
        events = []
        first = None
        for line in path.read_text(encoding='utf-8').splitlines():
            try:
                ev = json.loads(line)
            except ValueError:
                continue
            if first is None:
                first = ev.get('seq')
            if int(ev.get('seq') or 0) > from_seq:
                events.append(ev)
        if from_seq > 0 and first is not None and int(first) > from_seq + 1:
            raise AdapterError('not_found', 'retained events start after fromSeq')
        return {'protocolVersion': PROTOCOL_VERSION, 'events': events}

    # ---------- models / auth ----------

    def _models_cache_path(self):
        return self.state_dir / 'models-cache.json'

    def list_models(self):
        if self._models is not None:
            return self._models
        key = api_key()
        if key:
            try:
                models = fetch_models(key)
                self._models = models
                try:
                    self._models_cache_path().write_text(
                        json.dumps(models, ensure_ascii=False), encoding='utf-8')
                except OSError:
                    pass
                return models
            except Exception:
                pass
        try:
            cached = json.loads(self._models_cache_path().read_text(encoding='utf-8'))
            if isinstance(cached, list) and cached:
                self._models = cached
                return cached
        except (OSError, ValueError):
            pass
        self._models = [dict(m) for m in FALLBACK_MODELS]
        return self._models

    def auth_status(self):
        if api_key():
            return {'kind': 'api-key', 'status': 'ok',
                    'detail': f'API key is set (environment variable {KEY_ENV}).'}
        return {'kind': 'api-key', 'status': 'missing',
                'detail': f'No API key: set the {KEY_ENV} environment variable for the adapter process.'}

    def describe(self):
        return {
            'protocolVersion': PROTOCOL_VERSION,
            'adapter': {'id': ADAPTER_ID, 'name': ADAPTER_NAME, 'version': ADAPTER_VERSION},
            'agent': {'displayName': ADAPTER_ID},
            'capabilities': {
                'canEdit': True,
                'canPlan': False,
                'canInterrupt': True,
                'canResume': True,
                'canStream': True,
                'runsLocally': False,
                'authKind': 'api-key',
                'orchestration': True,
                'hostTools': True,
                'models': self.list_models(),
            },
            'route': 'direct',
            'auth': self.auth_status(),
            'limits': {
                'execConfinement': 'none',
                'approvalTimeoutSec': TOOL_WAIT_TIMEOUT_SEC,
                'operationRetentionSec': 86400,
                'eventRetentionSec': 86400,
            },
        }

    # ---------- request dispatch / idempotency ----------

    def request(self, method, params):
        handlers = {
            'describe': lambda p: self.describe(),
            'session.create': lambda p: self.idempotent(method, p, self.op_create),
            'session.send': lambda p: self.idempotent(method, p, self.op_send),
            'session.resume': lambda p: self.idempotent(method, p, self.op_send),
            'session.interrupt': lambda p: self.idempotent(method, p, self.op_interrupt),
            'session.stop': lambda p: self.idempotent(method, p, self.op_stop),
            'session.replay': lambda p: self.replay(p),
            'tool.respond': lambda p: self.idempotent(method, p, self.op_tool_respond),
            'approval.respond': lambda p: (_ for _ in ()).throw(
                invalid('this adapter never requests approvals')),
        }
        handler = handlers.get(method)
        if handler is None:
            raise AdapterError('protocol_error', f'unknown method: {method}', -32601)
        return handler(params)

    def idempotent(self, method, params, handler):
        op_id = params.get('operationId')
        if not op_id:
            return handler(params)
        key = str(op_id)
        with self._lock:
            prev = self.ops.get(key)
            if prev is not None:
                if prev.get('method') != method or prev.get('hash') != digest(
                        {k: v for k, v in params.items() if k != 'operationId'}):
                    raise invalid('operationId reused with different params')
                return prev.get('result')
        result = handler(params)
        with self._lock:
            self.ops[key] = {'method': method,
                             'hash': digest({k: v for k, v in params.items() if k != 'operationId'}),
                             'result': result}
            while len(self.ops) > 500:
                self.ops.pop(next(iter(self.ops)))
            self.save()
        return result

    # ---------- sessions ----------

    def _validate_model(self, model, effort):
        if model is None and effort is None:
            return
        known = {m['id']: m for m in self.list_models()}
        if model is not None and model not in known:
            raise invalid(f'unknown model: {model}')
        if effort is not None:
            if effort not in EFFORT_LEVELS:
                raise invalid(f'unknown effort: {effort}')
            if model is not None and known[model]['efforts'] and effort not in known[model]['efforts']:
                raise invalid(f'effort {effort} is not available for model {model}')

    def _default_model(self):
        models = self.list_models()
        chosen = next((m for m in models if m.get('isDefault')), models[0] if models else None)
        return chosen['id'] if chosen else None

    def _live_session(self, session_id):
        rec = self.sessions.get(session_id)
        if rec is None:
            raise AdapterError('not_found', f'unknown session: {session_id}')
        return rec

    def op_create(self, args):
        session_id = args.get('sessionId')
        if not session_id:
            raise invalid('sessionId is required')
        if session_id in self.sessions and not self.sessions[session_id].get('ended'):
            raise invalid(f'session already exists: {session_id}')
        cwd = args.get('cwd') or ''
        if not cwd or not Path(cwd).is_dir():
            raise AdapterError('not_found', f'cwd does not exist: {cwd}')
        role = args.get('role') or 'edit'
        if role not in ROLES:
            raise invalid(f'unknown role: {role}')
        model = args.get('model')
        effort = args.get('effort')
        self._validate_model(model, effort)
        if not api_key():
            raise AdapterError('auth_missing',
                               f'No API key: set the {KEY_ENV} environment variable.')
        parts = [
            ROLE_TEXT.get(role, ''),
            'メッセージやスレッド記録で投稿者（発言者）が [[user]] と表記されている場合、その投稿者はオーナー（このアプリの利用者）です。',
        ]
        if args.get('hostTools'):
            parts.append('このセッションではホストの共通ツールが使えます。ファイルの読み書きやコマンド実行は、ツール経由で行ってください。作業フォルダの外のパスも、利用者の承認が得られれば開けます。届かないと決めつけず、まずツールで試してください。')
        elif role == 'edit':
            parts.append('このセッションでは道具は使えません。実装内容はコードと手順の形で提示してください。')
        memory = args.get('projectMemory')
        if isinstance(memory, dict):
            memory = memory.get('content') or memory.get('text')
        if isinstance(memory, str) and memory.strip():
            parts.append('[Project shared memory]\n' + memory.strip())
        tools = args.get('hostTools') or []
        if not isinstance(tools, list) or any(
                not isinstance(t, dict) or not t.get('name') for t in tools):
            raise invalid('hostTools must be a list of {name, description, inputSchema}')
        rec = {
            'id': session_id, 'cwd': cwd, 'role': role,
            'model': model or self._default_model(), 'effort': effort,
            'system': '\n\n'.join(p for p in parts if p),
            'tools': tools,
            'history': [], 'seq': 0, 'ended': False, 'turn': None, 'turn_seq': 0,
        }
        self.sessions[session_id] = rec
        self.save()
        self.emit(session_id, 'session.started', model=rec['model'],
                  effort=rec['effort'], effortSource='applied')
        if args.get('initialPrompt'):
            self._start_turn(rec, str(args['initialPrompt']))
        return {'ok': True}

    def op_send(self, args):
        rec = self._live_session(args.get('sessionId'))
        text = args.get('text')
        if text is None:
            raise invalid('text is required')
        if rec.get('turn') is not None:
            raise AdapterError('busy', 'a turn is already running for this session')
        rec['ended'] = False
        self._start_turn(rec, str(text))
        return {'ok': True}

    def _cancel_turn(self, turn):
        turn.cancel_requested = True
        resp = turn.response
        if resp is not None:
            try:
                resp.close()
            except Exception:
                pass
        for wait in list(turn.waits.values()):
            wait['event'].set()

    def op_interrupt(self, args):
        rec = self._live_session(args.get('sessionId'))
        turn = rec.get('turn')
        if turn is not None:
            self._cancel_turn(turn)
        return {'ok': True}

    def op_tool_respond(self, args):
        call_id = args.get('callId')
        if not call_id:
            raise invalid('callId is required')
        for rec in self.sessions.values():
            turn = rec.get('turn')
            if turn is None:
                continue
            wait = turn.waits.get(call_id)
            if wait is not None:
                wait['result'] = {'ok': bool(args.get('ok')),
                                  'output': args.get('output'),
                                  'error': args.get('error')}
                wait['event'].set()
                return {'ok': True}
        raise AdapterError('not_found', f'unknown or finished tool call: {call_id}')

    def op_stop(self, args):
        rec = self._live_session(args.get('sessionId'))
        turn = rec.get('turn')
        if turn is not None:
            self._cancel_turn(turn)
            for _ in range(20):
                if turn.finished:
                    break
                time.sleep(0.25)
            if not turn.finished:
                self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='stopped')
        rec['ended'] = True
        self.save()
        self.emit(rec['id'], 'session.completed')
        return {'ok': True}

    # ---------- turns ----------

    def _start_turn(self, rec, text):
        rec['turn_seq'] = int(rec.get('turn_seq') or 0) + 1
        turn = TurnState(f"{rec['id']}-t{rec['turn_seq']}")
        rec['turn'] = turn
        threading.Thread(target=self._run_turn, args=(rec, turn, text), daemon=True).start()

    def _maybe_compact(self, rec, turn):
        """Best-effort history compaction (see the compaction
        section above). Never raises: a turn must not fail because
        its history could not be pruned."""
        try:
            if _decision_env() is None:
                return
            if _history_chars(rec['history']) <= COMPACT_TRIGGER_CHARS:
                return
            new_history, stats = compact_history(rec['history'])
            if new_history is not rec['history']:
                rec['history'] = new_history
                self.emit(rec['id'], 'session.activity', turn_id=turn.turn_id,
                          summary=f"履歴を圧縮しました（古いツール呼び出し {stats['dropped']} 件を削除、{stats['truncated']} 件の結果を短縮）")
        except Exception:
            pass

    def _run_turn(self, rec, turn, text):
        pending = [{'role': 'user', 'text': text}]
        try:
            self._maybe_compact(rec, turn)
            for _round in range(MAX_TOOL_ROUNDS + 1):
                if turn.cancel_requested:
                    raise _Interrupted()
                messages = list(rec['history']) + pending
                round_text, tool_calls, round_blocks = self._stream(rec, turn, messages)
                if turn.cancel_requested:
                    raise _Interrupted()
                if not tool_calls:
                    pending.append({'role': 'assistant', 'text': round_text})
                    rec['history'] = compact_no_reply_history(list(rec['history']) + pending)
                    self._finish_turn(rec, turn, 'completed', text=round_text)
                    return
                calls = []
                for tc in tool_calls:
                    turn.call_seq += 1
                    calls.append({'callId': f'{turn.turn_id}-c{turn.call_seq}',
                                  'providerId': tc.get('providerId'),
                                  'name': tc['name'], 'args': tc.get('args') or {},
                                  'sig': tc.get('sig')})
                entry = {'role': 'assistant', 'tool_calls': calls}
                if round_blocks:
                    entry['blocks'] = round_blocks
                if round_text:
                    entry['text'] = round_text
                pending.append(entry)
                results = self._await_tools(rec, turn, calls)
                if turn.cancel_requested:
                    raise _Interrupted()
                pending.append({'role': 'tool', 'results': results})
            raise _TurnError('unknown', f'tool loop exceeded {MAX_TOOL_ROUNDS} rounds')
        except _Interrupted:
            self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='cancelled')
        except _TurnError as e:
            if turn.cancel_requested:
                self._finish_turn(rec, turn, 'failed', error_kind='interrupted', detail='cancelled')
            else:
                self._finish_turn(rec, turn, 'failed', error_kind=e.kind, detail=e.detail)

    def _await_tools(self, rec, turn, calls):
        waits = {}
        for c in calls:
            wait = {'event': threading.Event(), 'result': None}
            waits[c['callId']] = wait
            turn.waits[c['callId']] = wait
        for c in calls:
            self.emit(rec['id'], 'tool.requested', turn_id=turn.turn_id,
                      callId=c['callId'], name=c['name'], args=c['args'])
        results = []
        for c in calls:
            wait = waits[c['callId']]
            wait['event'].wait(TOOL_WAIT_TIMEOUT_SEC)
            turn.waits.pop(c['callId'], None)
            res = wait['result']
            if res is None:
                # No answer in time (or the wait was woken by a
                # cancel): a denial-equivalent tool result.
                res = {'ok': False, 'output': None,
                       'error': 'the host did not answer this tool call in time'}
            results.append({'callId': c['callId'], 'providerId': c.get('providerId'),
                            'name': c['name'], 'ok': bool(res.get('ok')),
                            'output': res.get('output'), 'error': res.get('error')})
        return results

    def _stream(self, rec, turn, messages, allow_thinking_retry=True):
        url, headers, body = build_request(rec['model'], rec['effort'], rec['system'],
                                           messages, rec.get('tools') or None)
        req = urllib.request.Request(url, data=json.dumps(body).encode('utf-8'),
                                     headers=headers, method='POST')
        parser = StreamParser()
        # Transient provider errors (429 / 5xx, e.g. Gemini's 503
        # "high demand") retry with backoff before the turn fails;
        # the thinking-config 400 keeps its own one-time retry.
        resp = None
        for attempt in range(3):
            try:
                resp = http_open(req)
                break
            except urllib.error.HTTPError as e:
                detail = _http_detail(e)
                if (allow_thinking_retry and e.code == 400 and ('thinking' in detail.lower() or 'reasoning' in detail.lower())
                        and drop_thinking(body)):
                    req = urllib.request.Request(url, data=json.dumps(body).encode('utf-8'),
                                                 headers=headers, method='POST')
                    return self._stream_body(rec, turn, req, parser)
                if (e.code in (429, 500, 502, 503, 504) and attempt < 2
                        and not turn.cancel_requested):
                    time.sleep(2 if attempt == 0 else 6)
                    req = urllib.request.Request(url, data=json.dumps(body).encode('utf-8'),
                                                 headers=headers, method='POST')
                    continue
                raise _TurnError(classify_http(e.code, detail), f'HTTP {e.code}: {detail}')
            except urllib.error.URLError as e:
                raise _TurnError('timeout' if 'timed out' in str(e.reason) else 'unknown',
                                 f'connection failed: {e.reason}')
        return self._stream_body(rec, turn, resp, parser)

    def _stream_body(self, rec, turn, resp_or_req, parser):
        resp = resp_or_req
        if isinstance(resp, urllib.request.Request):
            try:
                resp = http_open(resp)
            except urllib.error.HTTPError as e:
                detail = _http_detail(e)
                raise _TurnError(classify_http(e.code, detail), f'HTTP {e.code}: {detail}')
            except urllib.error.URLError as e:
                raise _TurnError('timeout' if 'timed out' in str(e.reason) else 'unknown',
                                 f'connection failed: {e.reason}')
        turn.response = resp
        parts = []
        try:
            for raw in resp:
                if turn.cancel_requested:
                    break
                line = raw.decode('utf-8', 'replace').strip()
                if not line:
                    continue
                for delta in parser.feed(line):
                    parts.append(delta)
                    self.emit(rec['id'], 'message.delta', turn_id=turn.turn_id, text=delta)
        except Exception as e:
            if not turn.cancel_requested:
                raise _TurnError('unknown', f'stream interrupted: {type(e).__name__}')
        finally:
            try:
                resp.close()
            except Exception:
                pass
            turn.response = None
        if getattr(parser, 'error', None):
            raise _TurnError(*parser.error)
        if parser.usage:
            if turn.usage:
                turn.usage = {k: int(turn.usage.get(k) or 0) + int(parser.usage.get(k) or 0)
                              for k in ('inputTokens', 'outputTokens',
                                        'cacheReadTokens', 'cacheCreateTokens')}
            else:
                turn.usage = parser.usage
        return (''.join(parts), list(getattr(parser, 'tool_calls', []) or []),
                getattr(parser, 'round_blocks', None))

    def _finish_turn(self, rec, turn, status, error_kind=None, detail=None, text=None):
        with turn.lock:
            if turn.finished:
                return
            turn.finished = True
        if rec.get('turn') is turn:
            rec['turn'] = None
        if status == 'completed':
            final = text if text is not None else ''.join(turn.parts)
            if final:
                self.emit(rec['id'], 'message.completed', turn_id=turn.turn_id, text=final)
            usage = getattr(turn, 'usage', None)
            if usage:
                self.emit(rec['id'], 'usage', turn_id=turn.turn_id, **usage)
            self.emit(rec['id'], 'turn.completed', turn_id=turn.turn_id, finalText=final)
        else:
            self.emit(rec['id'], 'turn.failed', turn_id=turn.turn_id,
                      errorKind=error_kind or 'unknown', detail=detail or '')
        self.save()


class _TurnError(Exception):
    def __init__(self, kind, detail):
        super().__init__(detail)
        self.kind = kind
        self.detail = detail


class _Interrupted(Exception):
    pass


def _http_detail(error):
    try:
        raw = error.read().decode('utf-8', 'replace')
    except Exception:
        return ''
    try:
        data = json.loads(raw)
        msg = ((data.get('error') or {}).get('message')
               or (data.get('error') or {}).get('status') or '')
        return str(msg)[:300] or raw[:300]
    except ValueError:
        return raw[:300]
