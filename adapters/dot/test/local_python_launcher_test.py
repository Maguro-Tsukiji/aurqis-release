import json
import contextlib
import io
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import start_local as launcher


class PythonLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.identity = self.root / 'device-id'; self.identity.write_text('install', encoding='utf-8')
        self.binding = self.root / 'binding.json'
        self.binding.write_text(json.dumps({'version': 1, 'sourceDeviceId': 'device', 'environmentId': 'environment',
            'hostname': platform.node(), 'identityFile': str(self.identity), 'identityValue': 'install',
            'databaseFile': str(self.root / 'requests.sqlite'), 'allowedRoots': [str(self.root)]}), encoding='utf-8')
        self.state = self.root / 'state'; self.state.mkdir()

    def tearDown(self):
        self.temp.cleanup()

    def test_only_host_decrypted_and_child_environment_isolated(self):
        fixture = self.root / 'dummy-credentials.json'
        fixture.write_text(json.dumps({'DOT_HOST_TOKEN': 'dummy-encrypted-host', 'DOT_MCP_TOKEN': 'must-not-decrypt'}))
        seen = []
        token = launcher.load_host_token(fixture, lambda value: seen.append(value) or 'dummy-host')
        self.assertEqual(seen, ['dummy-encrypted-host'])
        inherited = {'PATH': 'normal', 'AURQIS2_DOT_HOST_TOKEN': 'remote', 'AURQIS2_DOT_NOTIFY_URL': 'https://your-relay.example', 'DOT_MCP_TOKEN': 'mcp', 'aurqis2_dot_relay_url': 'old'}
        env = launcher.child_environment(str(self.binding), str(self.state), token, inherited)
        self.assertEqual(env['AURQIS2_DOT_NOTIFY_TOKEN'], 'dummy-host')
        self.assertEqual(env['AURQIS2_DOT_NOTIFY_URL'], 'https://your-relay.example')
        self.assertNotIn('DOT_MCP_TOKEN', env)
        self.assertNotIn('AURQIS2_DOT_HOST_TOKEN', env)
        self.assertNotIn('aurqis2_dot_relay_url', env)
        self.assertEqual(inherited['DOT_MCP_TOKEN'], 'mcp')

    def test_state_owned_and_unmarked_state_rejected(self):
        with patch.dict(os.environ, {'LOCALAPPDATA': str(self.root)}):
            first = launcher.prepare_state(self.binding, self.state)
            self.assertEqual(first, launcher.prepare_state(self.binding, self.state))
            marker = self.state / 'local-launch-owner.json'
            owner = json.loads(marker.read_text()); owner['sourceDeviceId'] = 'other'
            marker.write_text(json.dumps(owner))
            with self.assertRaises(launcher.LaunchError):
                launcher.prepare_state(self.binding, self.state)
            old = self.root / 'old'; old.mkdir(); (old / 'state.json').write_text('{}')
            with self.assertRaises(launcher.LaunchError):
                launcher.prepare_state(self.binding, old)

    def test_invalid_credential_rejected(self):
        for value in ('', 'not hex', '0011', '76492d1116743f0423413b16050a5345'):
            with self.assertRaises(launcher.LaunchError):
                launcher.decrypt_current_user_dpapi(value)
        fixture = self.root / 'bad.json'; fixture.write_text('{"DOT_HOST_TOKEN":"dummy"}')
        with self.assertRaises(launcher.LaunchError):
            launcher.load_host_token(fixture, lambda _: 'bad\nsecret')

    def test_main_environment_fallback_and_empty_remote_guard(self):
        env = {'LOCALAPPDATA': str(self.root), 'AURQIS2_DOT_LOCAL_BINDING': str(self.binding), 'AURQIS2_DOT_STATE_DIR': str(self.state)}
        with patch.dict(os.environ, env, clear=True), patch('start_local.load_host_token', return_value='dummy-host') as load, patch('start_local.run_adapter', return_value=0) as run:
            self.assertEqual(launcher.main([]), 0)
            self.assertEqual(run.call_args.args[1:3], (str(self.binding.resolve()), str(self.state.resolve())))
            load.assert_called_once()
            os.environ['AURQIS2_DOT_RELAY_URL'] = ''
            errors = io.StringIO()
            with contextlib.redirect_stderr(errors):
                self.assertEqual(launcher.main([]), 1)
            self.assertEqual(load.call_count, 1)
            self.assertNotIn('dummy-host', errors.getvalue())

    def test_actual_launcher_process_stdio_and_eof(self):
        # Real launcher process with dummy token, not the adapter, DPAPI or any network client.
        child = self.root / 'echo.py'
        child.write_text("import json,sys,os\nfor line in sys.stdin:\n p=json.loads(line); print(json.dumps({'id':p['id'],'ok':os.environ.get('AURQIS2_DOT_NOTIFY_TOKEN')=='dummy-host'}),flush=True)\n", encoding='utf-8')
        runner = self.root / 'runner.py'
        runner.write_text('import sys\nsys.path.insert(0,' + repr(str(Path(launcher.__file__).parent)) + ')\nfrom start_local import run_adapter\nsys.exit(run_adapter(' + repr(str(child)) + ', "dummy-binding", "dummy-state", "dummy-host"))\n', encoding='utf-8')
        result = subprocess.run([sys.executable, '-B', str(runner)], input='{"id":17}\n', capture_output=True, text=True, timeout=10)
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertEqual(json.loads(result.stdout), {'id': 17, 'ok': True})
        self.assertEqual(result.stderr, '')
        self.assertNotIn('dummy-host', result.stdout)


if __name__ == '__main__':
    unittest.main()
