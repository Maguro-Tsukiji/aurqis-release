#!/usr/bin/env python3
"""Fake `opencode acp` for adapter tests.

Mimics the Mac failure: the default model's session offers effort
levels low/medium/high, but once the model is switched to
ollama/qwen3-coder:30b the thought_level option no longer offers
'high', and set_config_option with an un-offered value is rejected
with 'Invalid params: effort not found: high'.
"""
import json
import sys

MODEL_DEFAULT = 'opencode/some-free'
MODEL_OLLAMA = 'ollama/qwen3-coder:30b'


def config_options(model):
    efforts = ['low', 'medium'] if model == MODEL_OLLAMA else ['low', 'medium', 'high']
    return [
        {'id': 'model', 'category': 'model', 'currentValue': model,
         'options': [{'value': MODEL_DEFAULT, 'name': 'Some Free'},
                     {'value': MODEL_OLLAMA, 'name': 'Qwen3 Coder 30B'}]},
        {'id': 'effort', 'category': 'thought_level', 'currentValue': 'low',
         'options': [{'value': v, 'name': v} for v in efforts]},
        {'id': 'mode', 'category': 'mode', 'currentValue': 'build',
         'options': [{'value': 'build', 'name': 'Build'}, {'value': 'plan', 'name': 'Plan'}]},
    ]


def main():
    model = MODEL_DEFAULT
    out = sys.stdout
    for line in sys.stdin:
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
            result = {'protocolVersion': 1, 'agentCapabilities': {},
                      'authMethods': [], 'agentInfo': {'name': 'fake', 'version': '0'}}
        elif method == 'session/new':
            result = {'sessionId': 'acp-fake-1', 'configOptions': config_options(model)}
        elif method == 'session/set_config_option':
            cid, value = params.get('configId'), params.get('value')
            if cid == 'model':
                model = value
                result = {'configOptions': config_options(model)}
            elif cid in ('effort', 'thought_level'):
                offered = [o['value'] for o in config_options(model)[1]['options']]
                if value not in offered:
                    reply = {'jsonrpc': '2.0', 'id': rid,
                             'error': {'code': -32602,
                                       'message': f'Invalid params: effort not found: {value}'}}
                    out.write(json.dumps(reply) + '\n')
                    out.flush()
                    continue
                result = {'configOptions': config_options(model)}
            else:
                result = {'configOptions': config_options(model)}
        else:
            result = {}
        out.write(json.dumps({'jsonrpc': '2.0', 'id': rid, 'result': result}) + '\n')
        out.flush()


if __name__ == '__main__':
    main()
