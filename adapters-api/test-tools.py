#!/usr/bin/env python3
"""In-process host-tools loop test for an API-key adapter folder.

Usage: python3 test-tools.py <folder>

Patches core.http_open with canned provider streams:
  stream 1: the model calls read_file
  stream 2: the model answers with a final text
Then drives the Adapter directly:
  A) create (with hostTools) -> send -> tool.requested ->
     tool.respond ok -> message.completed + turn.completed, and
     the second request body must carry the tool result in the
     provider's own format (provider id included).
  B) same, but tool.respond ok=false (denied): the turn still
     completes and the denial reaches the model.
  C) interrupt while waiting for tool.respond: the turn ends as
     turn.failed / interrupted, and a late tool.respond gets
     not_found.
"""
import json
import os
import sys
import tempfile
import threading
import time

folder = os.path.abspath(sys.argv[1])
sys.path.insert(0, folder)
import core  # noqa: E402

os.environ[core.KEY_ENV] = 'dummy-key-for-tools-test'
ADAPTER_ID = core.ADAPTER_ID

TOOLS = [{'name': 'read_file', 'description': 'Read a file.',
          'inputSchema': {'type': 'object',
                          'properties': {'path': {'type': 'string'}},
                          'required': ['path']}}]
FINAL_TEXT = '読みました。要約します。'


def sse(payload):
    return ('data: ' + json.dumps(payload, ensure_ascii=False) + '\n').encode('utf-8')


def canned_streams():
    if ADAPTER_ID == 'gemini-api':
        s1 = [sse({'candidates': [{'content': {'role': 'model', 'parts': [
            {'functionCall': {'name': 'read_file', 'args': {'path': 'a.txt'}}}]}}]})]
        s2 = [sse({'candidates': [{'content': {'role': 'model', 'parts': [
            {'text': FINAL_TEXT}]}}],
            'usageMetadata': {'promptTokenCount': 10, 'candidatesTokenCount': 5}})]
        models = {'models': [{'name': 'models/test-model', 'displayName': 'Test',
                              'supportedGenerationMethods': ['generateContent']}]}
        marker = 'functionResponse'
        return s1, s2, models, marker
    if ADAPTER_ID == 'openai-api':
        s1 = [sse({'type': 'response.output_item.added', 'output_index': 0,
                   'item': {'type': 'function_call', 'id': 'fc_1', 'call_id': 'call_1',
                            'name': 'read_file', 'arguments': ''}}),
              sse({'type': 'response.function_call_arguments.delta',
                   'item_id': 'fc_1', 'delta': '{"path": "a.txt"}'}),
              sse({'type': 'response.output_item.done', 'output_index': 0,
                   'item': {'type': 'function_call', 'id': 'fc_1', 'call_id': 'call_1',
                            'name': 'read_file', 'arguments': '{"path": "a.txt"}'}}),
              sse({'type': 'response.completed', 'response': {'usage': {
                  'input_tokens': 10, 'output_tokens': 5,
                  'input_tokens_details': {'cached_tokens': 0}}}})]
        s2 = [sse({'type': 'response.output_text.delta', 'delta': FINAL_TEXT}),
              sse({'type': 'response.completed', 'response': {'usage': {
                  'input_tokens': 12, 'output_tokens': 6,
                  'input_tokens_details': {'cached_tokens': 0}}}})]
        models = {'data': [{'id': 'gpt-5'}]}
        marker = 'call_1'
        return s1, s2, models, marker
    # anthropic-api
    s1 = [sse({'type': 'message_start', 'message': {'usage': {'input_tokens': 10, 'output_tokens': 1}}}),
          sse({'type': 'content_block_start', 'index': 0,
               'content_block': {'type': 'tool_use', 'id': 'toolu_1', 'name': 'read_file'}}),
          sse({'type': 'content_block_delta', 'index': 0,
               'delta': {'type': 'input_json_delta', 'partial_json': '{"path": "a.txt"}'}}),
          sse({'type': 'content_block_stop', 'index': 0}),
          sse({'type': 'message_delta', 'usage': {'output_tokens': 5}}),
          sse({'type': 'message_stop'})]
    s2 = [sse({'type': 'message_start', 'message': {'usage': {'input_tokens': 12, 'output_tokens': 1}}}),
          sse({'type': 'content_block_start', 'index': 0, 'content_block': {'type': 'text', 'text': ''}}),
          sse({'type': 'content_block_delta', 'index': 0,
               'delta': {'type': 'text_delta', 'text': FINAL_TEXT}}),
          sse({'type': 'content_block_stop', 'index': 0}),
          sse({'type': 'message_delta', 'usage': {'output_tokens': 6}}),
          sse({'type': 'message_stop'})]
    models = {'data': [{'id': 'test-model', 'display_name': 'Test'}]}
    marker = 'toolu_1'
    return s1, s2, models, marker


S1, S2, MODELS, MARKER = canned_streams()
bodies = []
stream_queue = []
queue_lock = threading.Lock()


class FakeResponse:
    def __init__(self, lines):
        self._lines = lines

    def __iter__(self):
        return iter(self._lines)

    def read(self):
        return b''.join(self._lines)

    def close(self):
        pass


def fake_open(request):
    url = request.full_url
    if 'streamGenerateContent' in url or url.endswith('/responses') or url.endswith('/messages'):
        bodies.append(request.data.decode('utf-8'))
        with queue_lock:
            lines = stream_queue.pop(0)
        return FakeResponse(lines)
    return FakeResponse([json.dumps(MODELS).encode('utf-8')])


core.http_open = fake_open

events = []
adapter = core.Adapter(tempfile.mkdtemp(), emit=lambda ev: events.append(ev))
fails = []


def check(name, cond, extra=''):
    print(('PASS' if cond else 'FAIL'), name, extra)
    if not cond:
        fails.append(name)


def wait_event(type_, session_id, timeout=15):
    deadline = time.time() + timeout
    while time.time() < deadline:
        for ev in list(events):
            if ev.get('type') == type_ and ev.get('sessionId') == session_id:
                return ev
        time.sleep(0.05)
    return None


def run_session(sid, respond, expect):
    with queue_lock:
        stream_queue[:] = [list(S1), list(S2)]
    before = len(bodies)
    adapter.request('session.create', {
        'sessionId': sid, 'cwd': folder, 'role': 'edit',
        'hostTools': TOOLS, 'operationId': f'op-c-{sid}'})
    adapter.request('session.send', {
        'sessionId': sid, 'text': 'a.txt を読んで', 'operationId': f'op-s-{sid}'})
    req = wait_event('tool.requested', sid)
    check(f'{expect}.tool.requested', req is not None)
    if req is None:
        return
    check(f'{expect}.tool.name', req.get('name') == 'read_file')
    check(f'{expect}.tool.args', (req.get('args') or {}).get('path') == 'a.txt')
    call_id = req.get('callId')
    if respond == 'interrupt':
        adapter.request('session.interrupt', {'sessionId': sid, 'operationId': f'op-i-{sid}'})
        ev = wait_event('turn.failed', sid)
        check(f'{expect}.turn.failed', ev is not None)
        if ev:
            check(f'{expect}.kind_interrupted', ev.get('errorKind') == 'interrupted',
                  f"({ev.get('errorKind')})")
        try:
            adapter.request('tool.respond', {'callId': call_id, 'ok': True,
                                             'output': 'late', 'operationId': f'op-late-{sid}'})
            check(f'{expect}.late_respond_not_found', False, '(no error raised)')
        except core.AdapterError as e:
            check(f'{expect}.late_respond_not_found', e.kind == 'not_found', f'({e.kind})')
        return
    adapter.request('tool.respond', {
        'callId': call_id, 'operationId': f'op-tr-{sid}',
        'ok': respond == 'ok',
        'output': 'file body' if respond == 'ok' else None,
        'error': None if respond == 'ok' else 'denied by user'})
    ev = wait_event('turn.completed', sid)
    check(f'{expect}.turn.completed', ev is not None)
    done = wait_event('message.completed', sid)
    check(f'{expect}.message.completed', done is not None and done.get('text') == FINAL_TEXT)
    check(f'{expect}.two_requests', len(bodies) == before + 2, f'({len(bodies) - before})')
    if len(bodies) >= before + 2:
        second = bodies[before + 1]
        check(f'{expect}.result_in_body', MARKER in second, f'(marker {MARKER})')
        if respond == 'deny':
            check(f'{expect}.denial_in_body', 'denied by user' in second)


run_session('tools-a', 'ok', 'A')
run_session('tools-b', 'deny', 'B')
run_session('tools-c', 'interrupt', 'C')

print('RESULT:', 'ALL PASS' if not fails else f'FAILURES: {fails}')
sys.exit(1 if fails else 0)
