import json
import os
from pathlib import Path
import platform
import subprocess
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).parents[1]))
import device_binding as b
from local_store import LocalStore
from local_runtime import local_tool


class WorktreeBindingTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(); self.root = Path(self.temp.name).resolve()
        self.repo = self.root / 'approved'; self.repo.mkdir()
        self.common = self.repo / '.git'; self.common.mkdir()
        self.host = self.root / 'host'; self.host.mkdir()
        self.wtroot = self.host / 'worktrees'; self.wtroot.mkdir()
        self.wt = self.wtroot / 'session-1'; self.wt.mkdir()
        self.registry = self.host / 'worktrees.json'
        self.identity = self.root / 'device-id'; self.identity.write_text('installation')
        self.config = dict(version=1, sourceDeviceId='device', environmentId='environment', hostname=platform.node(), identityFile=str(self.identity), identityValue='installation', allowedRoots=[str(self.repo)], databaseFile=str(self.root / 'local.sqlite'), hostWorktreeRegistry=str(self.registry), hostWorktreeRoot=str(self.wtroot))
        self.binding_file = self.root / 'binding.json'
        self.record = dict(path=str(self.wt), repo=str(self.repo), branch='aurqis2/session-1')
        self.save()
        self.request = {'sourceDeviceId': 'device', 'sessionId': 'session-1', 'context': {'cwd': str(self.wt)}}

    def tearDown(self):
        self.temp.cleanup()

    def save(self):
        self.binding_file.write_text(json.dumps(self.config))
        self.registry.write_text(json.dumps({'session-1': self.record}))

    def git(self, cwd, *args):
        if args == ('rev-parse', '--git-common-dir'):
            return str(self.common) + '\n'
        if args == ('rev-parse', '--show-toplevel'):
            return str(self.wt if cwd == self.wt else self.repo) + '\n'
        if args == ('symbolic-ref', '--quiet', 'HEAD'):
            return 'refs/heads/aurqis2/session-1\n'
        if args == ('worktree', 'list', '--porcelain', '-z'):
            return 'worktree ' + str(self.wt) + '\0HEAD ' + 'a' * 40 + '\0branch refs/heads/aurqis2/session-1\0\0'
        raise AssertionError(args)

    def check(self):
        return b.check_request(b.load_binding(self.binding_file), self.request)

    def test_registered_and_git_verified_worktree(self):
        with patch.object(b, '_git', side_effect=self.git):
            self.assertEqual(self.check(), str(self.wt))

    def test_old_binding_still_allows_only_roots(self):
        self.config.pop('hostWorktreeRegistry'); self.config.pop('hostWorktreeRoot'); self.save()
        loaded = b.load_binding(self.binding_file)
        with self.assertRaises(b.BindingError):
            b.check_request(loaded, self.request)
        self.request['context']['cwd'] = str(self.repo)
        self.assertEqual(b.check_request(loaded, self.request), str(self.repo))

    def test_registry_missing_or_forged_not_enough(self):
        self.registry.unlink()
        with self.assertRaises(b.BindingError): self.check()
        self.save()
        # Real read-only git against these non-repository fixture directories must reject.
        with self.assertRaises(b.BindingError): self.check()

    def test_wrong_session_path_repo_or_branch(self):
        variants = [('path', str(self.repo)), ('repo', str(self.root)), ('branch', 'aurqis2/another')]
        for key, value in variants:
            with self.subTest(key=key):
                original = self.record[key]; self.record[key] = value; self.save()
                with patch.object(b, '_git', side_effect=self.git), self.assertRaises(b.BindingError): self.check()
                self.record[key] = original; self.save()
        self.request['sessionId'] = '../session-1'
        with self.assertRaises(b.BindingError): self.check()

    def test_git_common_dir_branch_or_registration_mismatch(self):
        other = self.root / 'other.git'; other.mkdir()
        for mismatch in ('common', 'branch', 'registration', 'top', 'prunable'):
            with self.subTest(mismatch=mismatch):
                def git(cwd, *args):
                    if mismatch == 'common' and cwd == self.wt and args == ('rev-parse', '--git-common-dir'): return str(other)
                    if mismatch == 'top' and args == ('rev-parse', '--show-toplevel'): return str(self.repo)
                    if mismatch == 'branch' and args[0] == 'symbolic-ref': return 'refs/heads/other'
                    if args[0] == 'worktree':
                        if mismatch == 'registration': return ''
                        if mismatch == 'prunable': return self.git(cwd, *args).replace('\0\0', '\0prunable stale\0\0')
                    return self.git(cwd, *args)
                with patch.object(b, '_git', side_effect=git), self.assertRaises(b.BindingError): self.check()

    def test_unconfigured_worktree_pair_rejected(self):
        self.config.pop('hostWorktreeRoot'); self.save()
        with self.assertRaises(b.BindingError): b.load_binding(self.binding_file)

    def test_terminal_history_is_explicit_read_only_and_cannot_claim(self):
        loaded = b.load_binding(self.binding_file)
        self.wt.rmdir(); self.registry.unlink()
        self.request['status'] = 'completed'
        self.assertEqual(b.check_request(loaded, self.request, require_existing=False, allow_terminal_history=True), str(self.wt))
        with self.assertRaises(b.BindingError):
            b.check_request(loaded, self.request, require_existing=False)
        with self.assertRaises((b.BindingError, FileNotFoundError)):
            b.check_request(loaded, self.request, require_existing=True, allow_terminal_history=True)
        self.request['status'] = 'claimed'
        with self.assertRaises(b.BindingError):
            b.check_request(loaded, self.request, require_existing=False, allow_terminal_history=True)

    def test_removed_terminal_worktree_runtime_read_only(self):
        store = LocalStore(self.config['databaseFile'], 'device')
        try:
            store.call('POST', '/dot/requests', dict(self.request, requestId='r', turnId='t', text='test', expiresAt=(datetime.now(timezone.utc)+timedelta(minutes=5)).isoformat()))
            store.tool('dot_claim_request', dict(requestId='r', claimId='c'))
            store.tool('dot_complete_request', dict(requestId='r', claimId='c', text='done'))
        finally:
            store.close()
        self.wt.rmdir(); self.registry.unlink()
        def tool(name, args):
            return local_tool(self.binding_file, 'environment', 'device', name, args)
        self.assertEqual(tool('dot_get_request', {'requestId':'r'})['result']['text'], 'done')
        self.assertEqual(len(tool('dot_get_recent_requests', {})['requests']), 1)
        for name, args in [('dot_claim_request', {'requestId':'r','claimId':'c'}),
                           ('dot_request_approval', {'requestId':'r','claimId':'c','approvalId':'a','kind':'tool','summary':'noop'}),
                           ('dot_complete_request', {'requestId':'r','claimId':'c','text':'done'})]:
            with self.subTest(name=name), self.assertRaises((b.BindingError, FileNotFoundError)):
                tool(name, args)

    def test_git_probe_is_read_only_and_drops_ambient_overrides(self):
        output = subprocess.CompletedProcess([], 0, b'ok\n', b'')
        with patch.dict(os.environ, {'GIT_DIR': 'malicious', 'GIT_CONFIG_COUNT': '1'}), patch('device_binding.shutil.which', return_value='git.exe'), patch('device_binding.subprocess.run', return_value=output) as run:
            self.assertEqual(b._git(self.repo, 'rev-parse', '--git-common-dir'), 'ok\n')
            args, kwargs = run.call_args
            self.assertEqual(args[0][-2:], ['rev-parse', '--git-common-dir'])
            self.assertNotIn('GIT_DIR', kwargs['env'])
            self.assertNotIn('GIT_CONFIG_COUNT', kwargs['env'])
            self.assertEqual(kwargs['env']['GIT_OPTIONAL_LOCKS'], '0')
            self.assertNotIn('GIT_CONFIG_GLOBAL', kwargs['env'])
            self.assertNotIn('GIT_CONFIG_NOSYSTEM', kwargs['env'])
            self.assertIn('--no-pager', args[0])
            self.assertNotIn('safe.directory', ' '.join(args[0]))
            self.assertEqual(kwargs['stdin'], subprocess.DEVNULL)
            self.assertNotIn('shell', kwargs)

    def test_git_safe_error_diagnostics(self):
        cases = [(subprocess.TimeoutExpired('secret command', 10), '(timeout)'),
                 (OSError(6, 'secret error'), '(os-error=6)'),
                 (subprocess.CompletedProcess([], 128, b'', b'secret stderr'), '(exit=128)'),
                 (subprocess.CompletedProcess([], 0, b'\xff', b''), '(invalid-utf8)')]
        for value, expected in cases:
            with self.subTest(expected=expected), patch('device_binding.shutil.which', return_value='git.exe'):
                with patch('device_binding.subprocess.run', side_effect=value if isinstance(value, Exception) else None, return_value=value):
                    with self.assertRaises(b.BindingError) as raised:
                        b._git(self.repo, 'rev-parse', '--git-common-dir')
                    self.assertIn(expected, str(raised.exception))
                    self.assertNotIn('secret', str(raised.exception))


if __name__ == '__main__':
    unittest.main()
