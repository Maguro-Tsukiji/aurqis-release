import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import start_desktop_local as launcher


class DesktopLauncherTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.exe = self.root / 'aurqis2.exe'; self.exe.write_bytes(b'fixture-not-executable')
        identity = self.root / 'identity'; identity.write_text('test', encoding='utf-8')
        self.binding = self.root / 'binding.json'
        self.binding.write_text(json.dumps({'version':1,'sourceDeviceId':'test','environmentId':'env',
            'hostname':platform.node(),'identityFile':str(identity),'identityValue':'test',
            'allowedRoots':[str(self.root)],'databaseFile':str(self.root / 'db.sqlite')}), encoding='utf-8')
        self.state = self.root / 'state'; self.state.mkdir()
        self.env = patch.dict(os.environ, {'LOCALAPPDATA':str(self.root),'SystemRoot':str(self.root),
            'DOT_MCP_TOKEN':'fake','DOT_OTHER_SECRET':'fake','AURQIS2_DOT_HOST_TOKEN':'fake'})
        self.env.start()
    def tearDown(self):
        self.env.stop(); self.temp.cleanup()
    def result(self, stdout='"System","4","Services","0","100 K"\n', code=0):
        return subprocess.CompletedProcess([], code, stdout, '')
    def test_configuration_sanitizes_without_mutation(self):
        command, env = launcher.launch_configuration(self.exe,self.binding,self.state)
        self.assertEqual(len(command), 1)
        self.assertTrue(os.path.samefile(command[0], self.exe))
        self.assertTrue(os.path.samefile(env['AURQIS2_DOT_STATE_DIR'], self.state))
        self.assertEqual({k for k in env if k.upper().startswith(('DOT_','AURQIS2_DOT_'))},
            {'AURQIS2_DOT_STATE_DIR','AURQIS2_DOT_LOCAL_BINDING'})
        self.assertEqual(os.environ['DOT_MCP_TOKEN'],'fake')
        self.assertEqual(list(self.state.iterdir()),[])
    def test_guard_fails_closed(self):
        for result in [self.result(''),self.result('ERROR'),self.result(code=1),
                       self.result('"AuRqIs2.ExE","52","Console","1","500 K"\n')]:
            with self.assertRaises(launcher.DesktopLaunchError):
                launcher.assert_desktop_stopped(Mock(return_value=result))
    def test_dry_run_never_launches(self):
        spawn = Mock()
        launcher.launch(self.exe,self.binding,self.state,True,Mock(return_value=self.result()),spawn)
        spawn.assert_not_called()
    def test_mock_launch_and_running_protection(self):
        spawn = Mock()
        launcher.launch(self.exe,self.binding,self.state,False,Mock(return_value=self.result()),spawn)
        self.assertFalse(spawn.call_args.kwargs['shell'])
        self.assertEqual(spawn.call_args.kwargs['cwd'],str(Path(launcher.__file__).resolve().parents[2]))
        spawn.reset_mock()
        with self.assertRaises(launcher.DesktopLaunchError):
            launcher.launch(self.exe,self.binding,self.state,False,
                Mock(return_value=self.result('"aurqis2.exe","22","Console","1","2 K"\n')),spawn)
        spawn.assert_not_called()
    def test_invalid_path_and_existing_unowned_state(self):
        with self.assertRaises(launcher.DesktopLaunchError):
            launcher.launch_configuration('relative.exe',self.binding,self.state)
        (self.state / 'state.json').write_text('{}')
        with self.assertRaises(launcher.DesktopLaunchError):
            launcher.launch_configuration(self.exe,self.binding,self.state)

if __name__ == '__main__':
    unittest.main()

