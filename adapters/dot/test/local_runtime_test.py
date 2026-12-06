import json
from pathlib import Path
import platform
import sys
import tempfile
import unittest
import io
import os
import queue
import subprocess
import threading
import time
from unittest.mock import patch
from urllib.error import HTTPError, URLError
from datetime import datetime, timedelta, timezone

sys.path.insert(0, str(Path(__file__).parents[1]))
from device_binding import load_binding, check_request, BindingError
from local_runtime import BoundLocalRelay, local_tool, deliver_once
from main import Adapter, Error


class RuntimeTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.identity = self.root / 'device-id'
        self.identity.write_text('test-installation', encoding='utf-8')
        self.binding = self.root / 'binding.json'
        self.config = {'version': 1, 'sourceDeviceId': 'test-device', 'environmentId': 'test-environment',
                       'hostname': platform.node(), 'identityFile': str(self.identity), 'identityValue': 'test-installation',
                       'databaseFile': str(self.root / 'requests.sqlite'), 'allowedRoots': [str(self.root)]}
        self.save()

    def save(self):
        self.binding.write_text(json.dumps(self.config), encoding='utf-8')

    def tearDown(self):
        self.temp.cleanup()

    def test_wrong_environment_rejected(self):
        with self.assertRaises(BindingError):
            load_binding(self.binding, 'another-environment')

    def test_wrong_host_rejected(self):
        self.config['hostname'] = 'not-this-machine'; self.save()
        with self.assertRaises(BindingError):
            load_binding(self.binding)

    def test_wrong_installation_rejected(self):
        self.identity.write_text('another-installation', encoding='utf-8')
        with self.assertRaises(BindingError):
            load_binding(self.binding)

    def test_wrong_device_and_path_rejected(self):
        binding = load_binding(self.binding, 'test-environment')
        for request in ({'sourceDeviceId': 'other', 'context': {'cwd': str(self.root)}},
                        {'sourceDeviceId': 'test-device', 'context': {'cwd': str(self.root.parent)}}):
            with self.assertRaises(BindingError):
                check_request(binding, request)

    def test_bound_adapter_roundtrip(self):
        relay = BoundLocalRelay(str(self.binding), Error)
        events = []
        adapter = Adapter(self.root / 'adapter', relay, events.append, autostart=False)
        try:
            adapter.handle('session.create', {'sessionId': 's', 'operationId': 'create', 'cwd': str(self.root),
                           'role': 'research', 'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'never'}})
            adapter.handle('session.send', {'sessionId': 's', 'operationId': 'send', 'text': 'safe nonce readback'})
            adapter.tick('s')
            def tool(name, args):
                return local_tool(str(self.binding), 'test-environment', 'test-device', name, args)
            rows = tool('dot_get_recent_requests', {})['requests']
            self.assertEqual(len(rows), 1)
            rid = rows[0]['requestId']
            self.assertEqual(rows[0]['sourceDeviceId'], 'test-device')
            with self.assertRaises(BindingError):
                local_tool(str(self.binding), 'wrong-env', 'test-device', 'dot_claim_request', {'requestId': rid, 'claimId': 'claim'})
            with self.assertRaises(BindingError):
                local_tool(str(self.binding), 'test-environment', 'other-device', 'dot_claim_request', {'requestId': rid, 'claimId': 'claim'})
            self.assertTrue(tool('dot_claim_request', {'requestId': rid, 'claimId': 'claim'})['acquired'])
            self.assertFalse(tool('dot_claim_request', {'requestId': rid, 'claimId': 'claim'})['acquired'])
            tool('dot_complete_request', {'requestId': rid, 'claimId': 'claim', 'text': 'nonce confirmed'})
            adapter.tick('s')
            self.assertEqual(events[-1]['finalText'], 'nonce confirmed')
            self.assertFalse(relay.store.pending_notifications())
        finally:
            adapter.store.close()
            relay.store.close()

    def test_notifier_metadata_only_and_retry_identity(self):
        relay = BoundLocalRelay(str(self.binding), Error)
        try:
            relay.call('POST', '/dot/requests', {'requestId': 'notification-test', 'sessionId': 's', 'turnId': 't',
                       'text': 'private body must stay local', 'context': {'cwd': str(self.root)},
                       'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()})
            sent = []
            class Opener:
                def open(self, req, timeout):
                    if req.get_header('User-agent') != 'AURQIS2-DotAdapter/1.0':
                        raise AssertionError('Missing application User-Agent')
                    data = json.loads(req.data)
                    sent.append(data)
                    return io.BytesIO(json.dumps({'status': 'delivered', 'eventId': data['eventId']}).encode())
            with patch('local_runtime.build_opener', return_value=Opener()):
                first = deliver_once(str(self.binding), 'https://notification.invalid', 'test-only')
                second = deliver_once(str(self.binding), 'https://notification.invalid', 'test-only')
            self.assertEqual(set(sent[0]), {'sourceDeviceId', 'requestId', 'eventId', 'timestamp', 'expiresAt'})
            self.assertEqual(sent[0], sent[1])
            self.assertTrue(first[0]['webhookDelivered'])
            self.assertFalse(first[0]['executionConfirmed'])
            self.assertEqual(first, second)
            self.assertNotIn('private body', json.dumps(sent))
        finally:
            relay.store.close()

    def test_notifier_safe_failure_diagnostics(self):
        relay = BoundLocalRelay(str(self.binding), Error)
        try:
            relay.call('POST', '/dot/requests', {'requestId': 'failure-test', 'sessionId': 's', 'turnId': 't',
                       'text': 'private', 'context': {'cwd': str(self.root)},
                       'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()})
            cases = [(HTTPError('https://secret-url.invalid', 403, 'secret reason', {}, io.BytesIO(b'secret body')), 'http_error', 403),
                     (URLError('secret transport detail'), 'transport_error', None),
                     (TimeoutError('secret timeout detail'), 'transport_error', None),
                     (RuntimeError('secret internal detail'), 'unexpected_error', None),
                     (b'not-json-secret', 'invalid_response', None),
                     (b'[]', 'invalid_response', None),
                     (b'x' * 16385, 'invalid_response', None),
                     (b'{"status":"delivered","eventId":"wrong"}', 'receipt_mismatch', None)]
            for value, error_type, status in cases:
                with self.subTest(error_type=error_type, status=status):
                    class Opener:
                        def open(self, req, timeout):
                            if isinstance(value, Exception):
                                raise value
                            return io.BytesIO(value)
                    with patch('local_runtime.build_opener', return_value=Opener()):
                        result = deliver_once(str(self.binding), 'https://notification.invalid', 'secret-token')[0]
                    self.assertFalse(result['webhookDelivered'])
                    self.assertEqual(result['errorType'], error_type)
                    self.assertEqual(result.get('httpStatus'), status)
                    self.assertNotIn('secret', json.dumps(result))
                    self.assertNotIn('notification.invalid', json.dumps(result))
        finally:
            relay.store.close()

    def test_removed_old_cwd_does_not_block_cursor_or_result_readback(self):
        relay = BoundLocalRelay(str(self.binding), Error)
        project = self.root / 'old-project'; project.mkdir()
        try:
            relay.call('POST', '/dot/requests', {'requestId': 'old', 'sessionId': 's', 'turnId': 't', 'text': 'test',
                       'context': {'cwd': str(project)}, 'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()})
            def tool(name, arguments):
                return local_tool(str(self.binding), 'test-environment', 'test-device', name, arguments)
            tool('dot_claim_request', {'requestId': 'old', 'claimId': 'claim'})
            tool('dot_complete_request', {'requestId': 'old', 'claimId': 'claim', 'text': 'done'})
            project.rmdir() # Only this test's newly created empty directory.
            self.assertEqual(tool('dot_get_request', {'requestId': 'old'})['result']['text'], 'done')
            self.assertEqual(tool('dot_get_recent_requests', {})['cursor'], 1)
        finally:
            relay.store.close()

    def test_stdio_local_process_roundtrip(self):
        env = dict(os.environ, AURQIS2_DOT_LOCAL_BINDING=str(self.binding),
                   AURQIS2_DOT_STATE_DIR=str(self.root / 'stdio-state'))
        for key in ('AURQIS2_DOT_RELAY_URL', 'AURQIS2_DOT_HOST_TOKEN', 'AURQIS2_DOT_NOTIFY_URL', 'AURQIS2_DOT_NOTIFY_TOKEN'):
            env.pop(key, None)
        process = subprocess.Popen([sys.executable, str(Path(__file__).parents[1] / 'main.py')],
                                   stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   text=True, encoding='utf-8', env=env)
        output = queue.Queue()
        def read():
            for line in process.stdout:
                output.put(json.loads(line))
        threading.Thread(target=read, daemon=True).start()
        def send(identifier, method, params):
            process.stdin.write(json.dumps({'jsonrpc': '2.0', 'protocolVersion': '1', 'id': identifier,
                                            'method': method, 'params': params}) + '\n')
            process.stdin.flush()
        def response(identifier):
            for _ in range(10):
                message = output.get(timeout=5)
                if message.get('id') == identifier:
                    return message
            self.fail('No matching response')
        try:
            send(1, 'session.create', {'sessionId': 'process', 'operationId': 'create', 'cwd': str(self.root),
                                      'role': 'research', 'permissionPolicy': {'mode': 'read-only', 'exec': 'none', 'approval': 'never'}})
            self.assertEqual(response(1)['result'], {'ok': True})
            send(2, 'session.send', {'sessionId': 'process', 'operationId': 'send', 'text': 'local-nonce'})
            self.assertEqual(response(2)['result'], {'ok': True})
            def tool(name, arguments):
                return local_tool(str(self.binding), 'test-environment', 'test-device', name, arguments)
            rows = []
            for _ in range(50):
                rows = tool('dot_get_recent_requests', {})['requests']
                if rows: break
                time.sleep(.1)
            self.assertEqual(rows[0]['text'], 'local-nonce')
            rid = rows[0]['requestId']
            self.assertTrue(tool('dot_claim_request', {'requestId': rid, 'claimId': 'process-claim'})['acquired'])
            tool('dot_complete_request', {'requestId': rid, 'claimId': 'process-claim', 'text': 'local-nonce-readback'})
            for _ in range(3):
                reply = output.get(timeout=6)
                if reply.get('params', {}).get('type') == 'turn.completed': break
            self.assertEqual(reply['params']['finalText'], 'local-nonce-readback')
            process.stdin.close(); process.wait(timeout=5)
            self.assertEqual(process.returncode, 0)
        finally:
            if not process.stdin.closed:
                process.stdin.close()
            if process.poll() is None:
                process.kill(); process.wait(timeout=5)
            process.stdout.close(); process.stderr.close()


if __name__ == '__main__':
    unittest.main()
