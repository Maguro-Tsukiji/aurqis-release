#!/usr/bin/env python3
"""Fake `opencode acp` that asks one elicitation mid-prompt.

On a prompt containing 'ASK', it sends an elicitation/create request
(form mode, one enum field 'color'), waits for the client's result,
then completes the turn echoing the exact result JSON it received.
"""
import json
import sys


def config_options():
    return [
        {'id': 'model', 'category': 'model', 'currentValue': 'fake/default',
         'options': [{'value': 'fake/default', 'name': 'Default'}]},
        {'id': 'effort', 'category': 'thought_level', 'currentValue': 'low',
         'options': [{'value': 'low', 'name': 'low'}]},
        {'id': 'mode', 'category': 'mode', 'currentValue': 'build',
         'options': [{'value': 'build', 'name': 'Build'}, {'value': 'plan', 'name': 'Plan'}]},
    ]


def main():
    out = sys.stdout
    lines = iter(sys.stdin)

    def send(obj):
        out.write(json.dumps(obj) + '\n')
        out.flush()

    for line in lines:
        line = line.strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except ValueError:
            continue
        if 'id' not in msg:
            continue
        rid, method = msg['id'], msg.get('method')
        params = msg.get('params') or {}
        if method == 'initialize':
            send({'jsonrpc': '2.0', 'id': rid, 'result': {
                'protocolVersion': 1, 'agentCapabilities': {},
                'authMethods': [], 'agentInfo': {'name': 'fake', 'version': '0'}}})
        elif method == 'session/new':
            send({'jsonrpc': '2.0', 'id': rid, 'result': {
                'sessionId': 'acp-fake-1', 'configOptions': config_options()}})
        elif method == 'session/prompt':
            text = ''.join(b.get('text', '') for b in params.get('prompt') or [])
            if 'ASK' in text:
                send({'jsonrpc': '2.0', 'id': 900, 'method': 'elicitation/create',
                      'params': {'mode': 'form', 'sessionId': 'acp-fake-1',
                                 'message': 'Which color do you like?',
                                 'requestedSchema': {
                                     'type': 'object',
                                     'properties': {'color': {
                                         'type': 'string', 'title': 'Color',
                                         'enum': ['red', 'blue']}},
                                     'required': ['color']}}})
                result = None
                for resp_line in lines:
                    try:
                        resp = json.loads(resp_line)
                    except ValueError:
                        continue
                    if resp.get('id') == 900:
                        result = resp.get('result')
                        break
                echo = 'elicitation result: ' + json.dumps(result, ensure_ascii=False)
                send({'jsonrpc': '2.0', 'method': 'session/update',
                      'params': {'sessionId': 'acp-fake-1', 'update': {
                          'sessionUpdate': 'agent_message_chunk',
                          'content': {'type': 'text', 'text': echo}}}})
            send({'jsonrpc': '2.0', 'id': rid, 'result': {'stopReason': 'end_turn'}})
        else:
            send({'jsonrpc': '2.0', 'id': rid, 'result': {}})


if __name__ == '__main__':
    main()
