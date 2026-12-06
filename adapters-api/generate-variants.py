#!/usr/bin/env python3
"""Generate the openai-api / anthropic-api adapter cores from the
gemini-api core by replacing (A) the header block (docstring,
constants, fallback models) and (B) the provider section between
the ===== markers. Everything else (state, events, sessions,
turns) is shared verbatim."""
import re
from pathlib import Path

BASE = Path(__file__).resolve().parent
src = (BASE / 'gemini-api' / 'core.py').read_text(encoding='utf-8')

head_end = src.index('\n\ndef now():')
tail = src[head_end:]
prov_start = tail.index('# ===== provider: HTTP + streaming =====')
prov_end = tail.index('# ===== end provider =====') + len('# ===== end provider =====')
shared_pre = tail[:prov_start]
shared_post = tail[prov_end:]

ROLE_TEXT = """ROLE_TEXT = {
    'research': 'あなたは調査担当です。質問に答え、根拠とともに結論を述べてください。',
    'edit': 'あなたは実装担当です。作業は、与えられた道具の範囲で行ってください。',
    'review': 'あなたはレビュー担当です。問題点と改善案を具体的に指摘してください。',
    'verify': 'あなたは検証担当です。与えられた内容を点検し、結果を述べてください。',
}"""

IMPORTS = """from __future__ import annotations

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

PROTOCOL_VERSION = '1'"""

EFFORTS = "EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']\nROLES = ('research', 'edit', 'review', 'verify')"


def head(doc, adapter_id, name, key_env, api_base, fallback):
    return f'''"""{doc}"""
{IMPORTS}
ADAPTER_ID = '{adapter_id}'
ADAPTER_NAME = '{name}'
ADAPTER_VERSION = '1.0.0'
KEY_ENV = '{key_env}'
API_BASE = '{api_base}'
HTTP_TIMEOUT_SEC = 600

{EFFORTS}
{ROLE_TEXT}

{fallback}'''


GEMINI_DOC = ''  # unused; gemini is the source

OPENAI_FALLBACK = """# Fallback model list, used until the live /models listing lands
# (and when no API key is set). Refreshed from the API at startup
# whenever a key is available and cached to models-cache.json.
FALLBACK_MODELS = [
    {'id': 'gpt-5', 'label': 'GPT-5', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': True},
    {'id': 'gpt-5-mini', 'label': 'GPT-5 mini', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': False},
    {'id': 'gpt-4.1', 'label': 'GPT-4.1', 'efforts': [], 'defaultEffort': None, 'isDefault': False},
    {'id': 'gpt-4o', 'label': 'GPT-4o', 'efforts': [], 'defaultEffort': None, 'isDefault': False},
]"""

OPENAI_PROVIDER = '''# ===== provider: HTTP + streaming =====

def api_key():
    return (os.environ.get(KEY_ENV) or '').strip()


def http_open(request):
    return urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SEC)


_EXCLUDE = ('audio', 'realtime', 'image', 'tts', 'transcribe', 'embedding',
            'moderation', 'search', 'dall-e', 'whisper', 'sora', 'codex', 'instruct')


def _is_chat_model(mid):
    if not mid.startswith(('gpt-', 'o1', 'o3', 'o4', 'chatgpt-')):
        return False
    return not any(x in mid for x in _EXCLUDE)


def _efforts_for(mid):
    if mid.startswith(('gpt-5', 'o1', 'o3', 'o4')):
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
    ids.sort(key=lambda i: (0 if i.startswith('gpt-5') else 1, i))
    models = []
    for mid in ids:
        efforts = _efforts_for(mid)
        models.append({'id': mid, 'label': mid, 'efforts': efforts,
                       'defaultEffort': 'medium' if efforts else None,
                       'isDefault': False})
    for m in models:
        if m['id'] == 'gpt-5' or m['id'].startswith('gpt-5'):
            m['isDefault'] = True
            break
    else:
        models[0]['isDefault'] = True
    return models


def build_request(model, effort, system, messages, tools=None):
    """messages: history entries (user/assistant text, assistant
    tool_calls, tool results; the new user message included, last).
    tools: host tool declarations [{name, description, inputSchema}]
    or None. Returns (url, headers, body)."""
    msgs = []
    if system:
        msgs.append({'role': 'system', 'content': system})
    for m in messages:
        if m['role'] == 'tool':
            for r in m['results']:
                content = (r.get('output') or '') if r.get('ok') else (
                    f"Error: {r.get('error') or 'error'}")
                msgs.append({'role': 'tool',
                             'tool_call_id': r.get('providerId') or r['callId'],
                             'content': content})
        elif m['role'] == 'assistant' and m.get('tool_calls'):
            msgs.append({'role': 'assistant', 'content': m.get('text') or None,
                         'tool_calls': [
                             {'id': c.get('providerId') or c['callId'],
                              'type': 'function',
                              'function': {'name': c['name'],
                                           'arguments': json.dumps(c.get('args') or {},
                                                                   ensure_ascii=False)}}
                             for c in m['tool_calls']]})
        else:
            msgs.append({'role': m['role'], 'content': m['text']})
    body = {'model': model, 'messages': msgs, 'stream': True,
            'stream_options': {'include_usage': True}}
    if tools:
        body['tools'] = [{'type': 'function', 'function': {
            'name': t['name'], 'description': t.get('description') or '',
            'parameters': t.get('inputSchema') or {'type': 'object'}}} for t in tools]
    if effort and model.startswith(('gpt-5', 'o1', 'o3', 'o4')):
        body['reasoning_effort'] = {'low': 'low', 'medium': 'medium', 'high': 'high',
                                    'xhigh': 'high', 'max': 'high'}[effort]
    url = f'{API_BASE}/chat/completions'
    headers = {'Authorization': f'Bearer {api_key()}',
               'Content-Type': 'application/json', 'Accept': 'text/event-stream'}
    return url, headers, body


class StreamParser:
    """One provider stream: feed raw lines, get text deltas back.
    Tool calls stream in fragments and are finalized into
    self.tool_calls ({'name', 'args', 'providerId'}) at [DONE]."""

    def __init__(self):
        self.usage = None
        self.error = None
        self.tool_calls = []
        self._tc = {}

    def _finish_tools(self):
        for idx in sorted(self._tc):
            slot = self._tc[idx]
            if not slot['name']:
                continue
            try:
                args = json.loads(slot['args']) if slot['args'] else {}
            except ValueError:
                args = {}
            self.tool_calls.append({'name': slot['name'], 'args': args,
                                    'providerId': slot['id'] or None})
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
        if data.get('error'):
            err = data['error'] or {}
            kind = 'rate_limited' if err.get('type') == 'rate_limit_error' else 'unknown'
            self.error = (kind, str(err.get('message') or 'stream error')[:300])
            return []
        usage = data.get('usage')
        if usage:
            details = usage.get('prompt_tokens_details') or {}
            self.usage = {
                'inputTokens': int(usage.get('prompt_tokens') or 0),
                'outputTokens': int(usage.get('completion_tokens') or 0),
                'cacheReadTokens': int(details.get('cached_tokens') or 0),
                'cacheCreateTokens': 0,
            }
        out = []
        for choice in data.get('choices') or []:
            delta = choice.get('delta') or {}
            if delta.get('content'):
                out.append(delta['content'])
            for tc in delta.get('tool_calls') or []:
                slot = self._tc.setdefault(tc.get('index') or 0,
                                           {'id': '', 'name': '', 'args': ''})
                if tc.get('id'):
                    slot['id'] = tc['id']
                fn = tc.get('function') or {}
                if fn.get('name'):
                    slot['name'] = fn['name']
                if fn.get('arguments'):
                    slot['args'] += fn['arguments']
        return out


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
    """OpenAI takes reasoning_effort inline; a rejection is not
    retried by dropping it. Always False."""
    return False

# ===== end provider ====='''

ANTHROPIC_FALLBACK = """# Fallback model list, used until the live /models listing lands
# (and when no API key is set). Refreshed from the API at startup
# whenever a key is available and cached to models-cache.json.
FALLBACK_MODELS = [
    {'id': 'claude-sonnet-5-5', 'label': 'Claude Sonnet 5.5', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': True},
    {'id': 'claude-opus-5-5', 'label': 'Claude Opus 5.5', 'efforts': ['low', 'medium', 'high'], 'defaultEffort': 'medium', 'isDefault': False},
]"""

ANTHROPIC_PROVIDER = '''# ===== provider: HTTP + streaming =====

ANTHROPIC_VERSION = '2023-06-01'


def api_key():
    return (os.environ.get(KEY_ENV) or '').strip()


def http_open(request):
    return urllib.request.urlopen(request, timeout=HTTP_TIMEOUT_SEC)


def _headers():
    return {'x-api-key': api_key(), 'anthropic-version': ANTHROPIC_VERSION,
            'Content-Type': 'application/json', 'Accept': 'text/event-stream'}


def fetch_models(key):
    req = urllib.request.Request(f'{API_BASE}/models',
                                 headers={'x-api-key': key,
                                          'anthropic-version': ANTHROPIC_VERSION})
    with http_open(req) as resp:
        data = json.loads(resp.read().decode('utf-8'))
    models = []
    for m in data.get('data') or []:
        mid = str(m.get('id') or '')
        if not mid:
            continue
        models.append({'id': mid, 'label': m.get('display_name') or mid,
                       'efforts': ['low', 'medium', 'high'],
                       'defaultEffort': 'medium', 'isDefault': False})
    if not models:
        raise ValueError('empty model list')
    for m in models:
        if 'sonnet' in m['id']:
            m['isDefault'] = True
            break
    else:
        models[0]['isDefault'] = True
    return models


def build_request(model, effort, system, messages, tools=None):
    """messages: history entries (user/assistant text, assistant
    tool_calls, tool results; the new user message included, last).
    tools: host tool declarations [{name, description, inputSchema}]
    or None. Returns (url, headers, body)."""
    msgs = []
    for m in messages:
        if m['role'] == 'tool':
            msgs.append({'role': 'user', 'content': [
                {'type': 'tool_result',
                 'tool_use_id': r.get('providerId') or r['callId'],
                 'content': (r.get('output') or '') if r.get('ok') else (r.get('error') or 'error'),
                 'is_error': not r.get('ok')}
                for r in m['results']]})
        elif m['role'] == 'assistant' and m.get('tool_calls'):
            # Thinking blocks captured during the original round must
            # be replayed verbatim ahead of the tool_use blocks, or
            # the API rejects the tool-result follow-up with a 400.
            content = list(m.get('blocks') or [])
            content += [{'type': 'text', 'text': m['text']}] if m.get('text') else []
            content += [{'type': 'tool_use',
                         'id': c.get('providerId') or c['callId'],
                         'name': c['name'], 'input': c.get('args') or {}}
                        for c in m['tool_calls']]
            msgs.append({'role': 'assistant', 'content': content})
        else:
            msgs.append({'role': m['role'], 'content': m['text']})
    body = {'model': model, 'max_tokens': 8192, 'stream': True, 'messages': msgs}
    if system:
        body['system'] = system
    if tools:
        body['tools'] = [{'name': t['name'], 'description': t.get('description') or '',
                          'input_schema': t.get('inputSchema') or {'type': 'object'}}
                         for t in tools]
    if effort:
        budget = {'low': 1024, 'medium': 8000, 'high': 20000,
                  'xhigh': 32000, 'max': 32000}[effort]
        body['thinking'] = {'type': 'enabled', 'budget_tokens': budget}
        body['max_tokens'] = min(budget + 16384, 65536)
    return f'{API_BASE}/messages', _headers(), body


class StreamParser:
    """One provider stream: feed raw lines, get text deltas back.
    Usage arrives split across message_start / message_delta and is
    accumulated into self.usage. Tool use blocks are assembled from
    content_block_start + input_json_delta fragments into
    self.tool_calls ({'name', 'args', 'providerId'})."""

    def __init__(self):
        self.usage = None
        self.error = None
        self._usage = {}
        self.tool_calls = []
        self.round_blocks = []
        self._blocks = {}

    def _publish_usage(self):
        u = self._usage
        if not u:
            return
        self.usage = {
            'inputTokens': int(u.get('input_tokens') or 0),
            'outputTokens': int(u.get('output_tokens') or 0),
            'cacheReadTokens': int(u.get('cache_read_input_tokens') or 0),
            'cacheCreateTokens': int(u.get('cache_creation_input_tokens') or 0),
        }

    def feed(self, line):
        if not line.startswith('data:'):
            return []
        try:
            data = json.loads(line[5:].strip())
        except ValueError:
            return []
        kind = data.get('type')
        if kind == 'error':
            err = data.get('error') or {}
            mapping = {'authentication_error': 'auth_expired',
                       'rate_limit_error': 'rate_limited',
                       'invalid_request_error': 'protocol_error',
                       'overloaded_error': 'rate_limited'}
            self.error = (mapping.get(err.get('type'), 'unknown'),
                          str(err.get('message') or 'stream error')[:300])
            return []
        if kind == 'message_start':
            self._usage.update((data.get('message') or {}).get('usage') or {})
            self._publish_usage()
            return []
        if kind == 'message_delta':
            self._usage.update(data.get('usage') or {})
            self._publish_usage()
            return []
        if kind == 'content_block_start':
            block = data.get('content_block') or {}
            if block.get('type') == 'tool_use':
                self._blocks[data.get('index') or 0] = {
                    'id': block.get('id') or '', 'name': block.get('name') or '',
                    'json': ''}
            if block.get('type') == 'thinking':
                self._blocks[data.get('index') or 0] = {
                    'kind': 'thinking', 'thinking': block.get('thinking') or '',
                    'signature': block.get('signature') or ''}
            return []
        if kind == 'content_block_delta':
            delta = data.get('delta') or {}
            if delta.get('type') == 'text_delta' and delta.get('text'):
                return [delta['text']]
            if delta.get('type') == 'input_json_delta':
                slot = self._blocks.get(data.get('index') or 0)
                if slot is not None:
                    slot['json'] += delta.get('partial_json') or ''
            if delta.get('type') == 'thinking_delta':
                slot = self._blocks.get(data.get('index') or 0)
                if slot is not None and slot.get('kind') == 'thinking':
                    slot['thinking'] += delta.get('thinking') or ''
            if delta.get('type') == 'signature_delta':
                slot = self._blocks.get(data.get('index') or 0)
                if slot is not None and slot.get('kind') == 'thinking':
                    slot['signature'] = delta.get('signature') or slot.get('signature') or ''
            return []
        if kind == 'content_block_stop':
            slot = self._blocks.pop(data.get('index') or 0, None)
            if slot is not None and slot.get('kind') == 'thinking':
                self.round_blocks.append({'type': 'thinking',
                                          'thinking': slot.get('thinking') or '',
                                          'signature': slot.get('signature') or ''})
            elif slot is not None and slot.get('name'):
                try:
                    args = json.loads(slot['json']) if slot['json'] else {}
                except ValueError:
                    args = {}
                self.tool_calls.append({'name': slot['name'], 'args': args,
                                        'providerId': slot['id'] or None})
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
    """Remove the thinking configuration from a request body (for
    the one-time retry when the API rejects it). True if removed."""
    if 'thinking' in body:
        del body['thinking']
        body['max_tokens'] = 8192
        return True
    return False

# ===== end provider ====='''

VARIANTS = {
    'openai-api': {
        'head': head(
            'AURQIS2 OpenAI API adapter — core.\n\n'
            'Process-type adapter (spec: docs/aurqis2-adapter-protocol-v1.md)\n'
            'that talks to the OpenAI API directly over HTTPS with an API\n'
            'key. The adapter has no tools of its own; when the host grants\n'
            'host tools (spec v1.7, capability `hostTools`), the model can\n'
            'call them through tool.requested / tool.respond and the adapter\n'
            'runs the inference loop. Conversations live in the adapter (one\n'
            'history per session, persisted under the state dir), replies\n'
            'stream back as message.delta events.\n\n'
            'Auth: the API key comes from the OPENAI_API_KEY environment\n'
            'variable. It is never logged, persisted, or echoed; describe\n'
            'only reports whether it is present.',
            'openai-api', 'OpenAI API', 'OPENAI_API_KEY',
            'https://api.openai.com/v1', OPENAI_FALLBACK),
        'provider': OPENAI_PROVIDER,
        'manifest_name': 'OpenAI API',
        'readme': ('OpenAI API（Chat Completions）に HTTPS で直接つなぎ、ストリーミングで\n'
                   '返答する。ツール実行・ファイル編集はしない（canEdit / canPlan は false）。\n\n'
                   '- 認証: 環境変数 `OPENAI_API_KEY`。キーは保存・ログ出力しない。\n'
                   '- モデル一覧は起動時に `/v1/models` から取得してキャッシュし、取れない\n'
                   '  場合は同梱のフォールバック一覧を使う。\n'),
    },
    'anthropic-api': {
        'head': head(
            'AURQIS2 Anthropic API adapter — core.\n\n'
            'Process-type adapter (spec: docs/aurqis2-adapter-protocol-v1.md)\n'
            'that talks to the Anthropic API (Messages) directly over HTTPS\n'
            'with an API key. The adapter has no tools of its own; when the\n'
            'host grants host tools (spec v1.7, capability `hostTools`), the\n'
            'model can call them through tool.requested / tool.respond and\n'
            'the adapter runs the inference loop. Conversations live in the\n'
            'adapter (one history per session, persisted under the state\n'
            'dir), replies stream back as message.delta events.\n\n'
            'Auth: the API key comes from the ANTHROPIC_API_KEY environment\n'
            'variable. It is never logged, persisted, or echoed; describe\n'
            'only reports whether it is present.',
            'anthropic-api', 'Anthropic API', 'ANTHROPIC_API_KEY',
            'https://api.anthropic.com/v1', ANTHROPIC_FALLBACK),
        'provider': ANTHROPIC_PROVIDER,
        'manifest_name': 'Anthropic API',
        'readme': ('Anthropic API（Messages）に HTTPS で直接つなぎ、ストリーミングで返答\n'
                   'する。ツール実行・ファイル編集はしない（canEdit / canPlan は false）。\n\n'
                   '- 認証: 環境変数 `ANTHROPIC_API_KEY`。キーは保存・ログ出力しない。\n'
                   '- モデル一覧は起動時に `/v1/models` から取得してキャッシュし、取れない\n'
                   '  場合は同梱のフォールバック一覧を使う。\n'),
    },
}

main_py = (BASE / 'gemini-api' / 'main.py').read_text(encoding='utf-8')

for adapter_id, v in VARIANTS.items():
    folder = BASE / adapter_id
    folder.mkdir(exist_ok=True)
    core = v['head'] + shared_pre + v['provider'] + shared_post
    (folder / 'core.py').write_text(core, encoding='utf-8')
    (folder / 'main.py').write_text(main_py, encoding='utf-8')
    manifest = ('{"entry":{"args":["main.py"],"command":"python"},"id":"%s",'
                '"kind":"agent","name":"%s","protocol":"aurqis2-adapter/1","version":"1.0.0"}'
                % (adapter_id, v['manifest_name']))
    (folder / 'agent-adapter.json').write_text(manifest, encoding='utf-8')
    readme = (f'# {v["manifest_name"]} adapter (AURQIS)\n\n'
              f'APIキー型アダプター。{v["readme"]}'
              f'- セッションの会話履歴はアダプター側に保持し、状態フォルダ\n'
              f'  （`%LOCALAPPDATA%\\aurqis2\\adapters\\{adapter_id}`）に保存する。\n'
              f'- 状態: 作成済み・未登録（本体への組み込みはまだ行わない）。\n'
              f'  登録時はこのフォルダを `adapters/` へ移す。\n')
    (folder / 'README.md').write_text(readme, encoding='utf-8')
    print('generated', adapter_id)
