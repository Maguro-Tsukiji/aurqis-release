"""Drives the adapter core against fake ACP agents that differ from OpenCode.

Run: python -m unittest adapters/opencode/test/test_acp_agents.py
"""
import json
from pathlib import Path
import sys
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT))
import core  # noqa: E402

FAKE = r'''
import json, sys
flags, log_path = set(sys.argv[1].split(',')), sys.argv[2]
URI = 'https://agentclientprotocol.com/protocol/session-modes#'
signed_in = 'auth' not in flags
def log(m):
    with open(log_path, 'a', encoding='utf-8') as f: f.write(json.dumps(m) + '\n')
def send(m):
    sys.stdout.write(json.dumps({'jsonrpc': '2.0', **m}) + '\n'); sys.stdout.flush()
def session():
    r = {'sessionId': 'native-1'}
    if 'legacy' in flags:
        r['models'] = {'currentModelId': 'm1', 'availableModels': [{'modelId': 'm1', 'name': 'One'}, {'modelId': 'm2', 'name': 'Two'}]}
        r['modes'] = {'currentModeId': URI + 'agent', 'availableModes': [{'id': URI + 'agent', 'name': 'Agent'}, {'id': URI + 'plan', 'name': 'Plan'}]}
    if 'config' in flags:
        r['configOptions'] = [
            {'id': 'model', 'currentValue': 'g1', 'options': [{'group': 'a', 'name': 'A', 'options': [{'value': 'g1', 'name': 'G1'}]}, {'group': 'b', 'name': 'B', 'options': [{'value': 'g2', 'name': 'G2'}]}]},
            {'id': 'mode', 'category': 'mode', 'currentValue': 'default', 'options': [{'value': 'default', 'name': 'Default'}, {'value': 'yolo', 'name': 'Yolo'}]}]
    return r
for line in sys.stdin:
    m = json.loads(line); log(m)
    method, i = m.get('method'), m.get('id')
    if method == 'initialize':
        auth = [{'id': 'browser_login', 'name': 'Log in'}] + ([{'id': 'cached_token', 'name': 'Cached'}] if 'cached' in flags else [])
        send({'id': i, 'result': {'protocolVersion': 1, 'agentCapabilities': {'loadSession': 'load' in flags}, 'authMethods': auth}})
    elif method == 'authenticate':
        signed_in = True; send({'id': i, 'result': {}})
    elif method in ('session/new', 'session/load'):
        if signed_in: send({'id': i, 'result': session()})
        else: send({'id': i, 'error': {'code': -32000, 'message': 'Authentication required'}})
    elif method == 'session/prompt':
        prompt = i
        send({'id': 'p1', 'method': 'session/request_permission', 'params': {'toolCall': {'toolCallId': 't1', 'title': 'npm test'}, 'options': [{'optionId': 'yes', 'kind': 'allow_once'}, {'optionId': 'no', 'kind': 'reject_once'}]}})
    elif i == 'p1':
        send({'method': 'session/update', 'params': {'update': {'sessionUpdate': 'agent_message_chunk', 'content': {'type': 'text', 'text': m['result']['outcome'].get('optionId', 'cancelled')}}}})
        send({'id': prompt, 'result': {'stopReason': 'end_turn'}})
    elif i is not None:
        send({'id': i, 'result': {}})
'''


class AcpAgentTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(ignore_cleanup_errors=True)
        self.dir = Path(self.tmp.name)
        self.adapters = []

    def tearDown(self):
        for a in self.adapters:
            a.shutdown()
        self.tmp.cleanup()

    def start(self, flags, state='state'):
        script = self.dir / 'fake.py'
        script.write_text(FAKE, encoding='utf-8')
        self.log = self.dir / 'log.jsonl'
        self.events = []
        agent = core.AcpAgent('fake', 'Fake CLI', [str(script), flags, str(self.log)])
        adapter = core.OpencodeAdapter(self.dir / state, cli=sys.executable, emit=self.events.append, agent=agent)
        self.adapters.append(adapter)
        return adapter

    def create(self, adapter, mode='edit', **extra):
        return adapter.request('session.create', {'sessionId': 's1', 'cwd': str(self.dir), 'role': 'edit',
                                                  'permissionPolicy': {'mode': mode}, **extra})

    def sent(self, method):
        return [m['params'] for m in map(json.loads, self.log.read_text(encoding='utf-8').splitlines()) if m.get('method') == method]

    def wait(self, kind):
        deadline = time.time() + 15
        while time.time() < deadline:
            found = [e for e in self.events if e['type'] == kind]
            if found:
                return found[-1]
            time.sleep(0.05)
        self.fail(f'no {kind}: {self.events}')

    def test_describe_names_the_agent_and_lists_its_models(self):
        d = self.start('legacy').describe()
        self.assertEqual((d['adapter']['id'], d['agent']['displayName']), ('fake', 'Fake CLI'))
        self.assertEqual([m['id'] for m in d['capabilities']['models']], ['m1', 'm2'])
        self.assertEqual(d['auth']['status'], 'ok')

    def test_grouped_config_options_without_a_category(self):
        adapter = self.start('config')
        self.assertEqual([m['id'] for m in adapter.list_models()], ['g1', 'g2'])
        self.create(adapter, model='g2')
        self.assertIn({'sessionId': 'native-1', 'configId': 'model', 'value': 'g2'}, self.sent('session/set_config_option'))

    def test_model_and_read_only_mode_use_the_older_methods(self):
        self.create(self.start('legacy'), mode='read-only', model='m2')
        self.assertEqual(self.sent('session/set_model')[-1]['modelId'], 'm2')
        self.assertTrue(self.sent('session/set_mode')[-1]['modeId'].endswith('#plan'))

    def test_edit_leaves_the_agents_own_mode_alone_and_restores_it(self):
        adapter = self.start('legacy')
        self.create(adapter)
        self.assertEqual(self.sent('session/set_mode'), [])
        for mode, ending in (('read-only', '#plan'), ('edit', '#agent')):
            self.events.clear()
            adapter.request('session.send', {'sessionId': 's1', 'text': 'x', 'permissionPolicy': {'mode': mode}})
            if mode == 'edit':
                adapter.request('approval.respond', {'approvalId': self.wait('approval.requested')['approvalId'], 'decision': 'deny'})
            self.wait('turn.completed')
            self.assertTrue(self.sent('session/set_mode')[-1]['modeId'].endswith(ending))

    def test_missing_read_only_mode_is_reported_and_requests_are_refused(self):
        adapter = self.start('config')
        self.create(adapter, mode='read-only')
        self.assertIn('読み取り専用モードがありません', self.wait('session.activity')['text'])
        adapter.request('session.send', {'sessionId': 's1', 'text': 'x'})
        self.assertEqual(self.wait('turn.completed')['finalText'], 'no')

    def test_approval_reaches_the_agent(self):
        adapter = self.start('legacy')
        self.create(adapter, initialPrompt='go')
        adapter.request('approval.respond', {'approvalId': self.wait('approval.requested')['approvalId'], 'decision': 'allow'})
        self.assertEqual(self.wait('turn.completed')['finalText'], 'yes')

    def test_background_check_never_starts_a_browser_login(self):
        adapter = self.start('auth')
        adapter.list_models()
        self.assertEqual(adapter.auth_status()['status'], 'missing')
        self.assertEqual(self.sent('authenticate'), [])
        self.create(adapter)  # the user is waiting now
        self.assertEqual(self.sent('authenticate')[-1]['methodId'], 'browser_login')

    def test_stored_sign_in_is_preferred(self):
        adapter = self.start('auth,cached')
        self.assertEqual(adapter.auth_status()['status'], 'ok')
        self.assertEqual({p['methodId'] for p in self.sent('authenticate')}, {'cached_token'})

    def test_restart_reopens_or_restarts_the_conversation(self):
        for flags, loads in (('load', 1), ('legacy', 0)):
            state = 'state-' + flags
            first = self.start(flags, state)
            self.create(first, projectMemory='MEMORY')
            first.shutdown()
            self.log.unlink()
            second = self.start(flags, state)
            second.request('session.resume', {'sessionId': 's1', 'text': 'again'})
            self.wait('approval.requested')
            self.assertEqual(len(self.sent('session/load')), loads)
            prompt = self.sent('session/prompt')[-1]['prompt'][0]['text']
            # Only a conversation that starts over needs its instructions again.
            self.assertEqual('MEMORY' in prompt, loads == 0)
            second.request('session.stop', {'sessionId': 's1'})


if __name__ == '__main__':
    unittest.main()
