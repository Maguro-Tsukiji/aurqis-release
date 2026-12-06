import importlib.util
import pathlib
import tempfile
import threading
import unittest
from datetime import datetime, timedelta, timezone

spec = importlib.util.spec_from_file_location('local_store', pathlib.Path(__file__).parents[1] / 'local_store.py')
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)


class LocalStoreTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.path = pathlib.Path(self.tmp.name) / 'private.db'
        self.s = m.LocalStore(self.path, 'device-1')
        self.body = dict(requestId='r1', sessionId='s1', turnId='t1', text='private prompt', expiresAt=m.stamp(datetime.now(timezone.utc) + timedelta(minutes=5)), context={'approvalTimeoutSec': 60, 'permissionPolicy': {'approval': 'on-request'}})

    def tearDown(self):
        self.s.close(); self.tmp.cleanup()

    def create(self):
        return self.s.call('POST', '/dot/requests', self.body)

    def claim(self, key='claim1'):
        return self.s.tool('dot_claim_request', {'requestId': 'r1', 'claimId': key})

    def approval(self):
        return self.s.tool('dot_request_approval', dict(requestId='r1', claimId='claim1', approvalId='a1', kind='tool', summary='echo hello'))

    def test_create_idempotency_restart_and_outbox_privacy(self):
        first = self.create(); second = self.create()
        self.assertEqual(first['sequence'], second['sequence'])
        events = self.s.pending_notifications()
        self.assertEqual(len(events), 1)
        self.assertNotIn('private prompt', m.canonical(events))
        self.assertEqual(events[0]['data']['sourceDeviceId'], 'device-1')
        self.assertEqual(events[0]['expiresAt'], first['expiresAt'])
        self.s.mark_notification_attempt(events[0]['eventId'], True)
        self.s.close(); self.s = m.LocalStore(self.path, 'device-1')
        self.assertEqual(events[0]['eventId'], self.s.pending_notifications()[0]['eventId'])
        with self.assertRaises(m.LocalStoreError):
            self.s.call('POST', '/dot/requests', dict(self.body, text='changed'))

    def test_wrong_device_fails_closed(self):
        self.create()
        with self.assertRaises(m.LocalStoreError):
            m.LocalStore(self.path, 'device-2')
        with self.assertRaises(m.LocalStoreError):
            self.s.call('POST', '/dot/requests', dict(self.body, sourceDeviceId='device-2'))

    def test_atomic_concurrent_claim_single_winner(self):
        self.create(); second = m.LocalStore(self.path, 'device-1'); results = []
        def claim(store, cid):
            results.append(store.tool('dot_claim_request', {'requestId': 'r1', 'claimId': cid})['acquired'])
        a = threading.Thread(target=claim, args=(self.s, 'c1')); b = threading.Thread(target=claim, args=(second, 'c2'))
        a.start(); b.start(); a.join(); b.join(); second.close()
        self.assertEqual(sorted(results), [False, True])
        self.assertFalse(self.claim()['acquired'])
        self.assertEqual(self.s.pending_notifications(), [])

    def test_complete_exact_retry_only(self):
        self.create(); self.assertTrue(self.claim()['acquired'])
        args = dict(requestId='r1', claimId='claim1', text='finished')
        self.assertEqual(self.s.tool('dot_complete_request', args)['status'], 'completed')
        self.assertEqual(self.s.tool('dot_complete_request', args)['status'], 'completed')
        for changed in (dict(args, text='changed'), dict(args, claimId='other')):
            with self.assertRaises(m.LocalStoreError):
                self.s.tool('dot_complete_request', changed)

    def test_cancel_before_create_and_after_claim(self):
        self.s.call('POST', '/dot/requests/r1/cancel')
        self.assertEqual(self.create()['status'], 'cancelled')
        self.assertFalse(self.claim()['acquired'])
        self.assertEqual(self.s.pending_notifications(), [])
        self.body['requestId'] = 'r2'; self.create()
        self.s.tool('dot_claim_request', dict(requestId='r2', claimId='c2'))
        self.assertFalse(self.s.call('POST', '/dot/requests/r2/cancel')['cancelled'])
        self.assertTrue(self.s.tool('dot_get_request', dict(requestId='r2'))['stopRequested'])

    def test_expired_request_never_claimed(self):
        self.body['expiresAt'] = m.stamp(datetime.now(timezone.utc) - timedelta(seconds=1))
        self.assertEqual(self.create()['status'], 'cancelled')
        self.assertFalse(self.claim()['acquired'])

    def test_approval_blocks_completion_and_resolution_wakes_once(self):
        self.create(); self.claim(); first = self.approval()['approvals'][0]
        self.assertEqual(first['expiresAt'], self.approval()['approvals'][0]['expiresAt'])
        with self.assertRaises(m.LocalStoreError):
            self.s.tool('dot_complete_request', dict(requestId='r1', claimId='claim1', text='no'))
        self.s.call('POST', '/dot/requests/r1/approvals/a1/respond', {'decision': 'allow'})
        self.s.call('POST', '/dot/requests/r1/approvals/a1/respond', {'decision': 'allow'})
        self.assertEqual(len(self.s.pending_notifications()), 1)
        self.assertEqual(self.s.pending_notifications()[0]['data']['approvalId'], 'a1')
        with self.assertRaises(m.LocalStoreError):
            self.s.call('POST', '/dot/requests/r1/approvals/a1/respond', {'decision': 'deny'})
        self.s.tool('dot_complete_request', dict(requestId='r1', claimId='claim1', text='done'))
        self.assertEqual(self.s.pending_notifications(), [])

    def test_approval_expiry_denies_and_wakes(self):
        self.create(); self.claim(); self.approval()
        self.s.db.execute('UPDATE approvals SET expires_at=?', (m.stamp(datetime.now(timezone.utc) - timedelta(seconds=1)),))
        request = self.s.tool('dot_get_request', dict(requestId='r1'))
        self.assertEqual(request['approvals'][0]['decision'], 'deny')
        self.assertEqual(request['approvals'][0]['by'], 'timeout')
        self.assertEqual(len(self.s.pending_notifications()), 1)
        with self.assertRaises(m.LocalStoreError):
            self.s.call('POST', '/dot/requests/r1/approvals/a1/respond', {'decision': 'allow'})

    def test_never_policy_denies(self):
        self.body['context']['permissionPolicy']['approval'] = 'never'
        self.create(); self.claim()
        self.assertEqual(self.approval()['approvals'][0]['decision'], 'deny')

    def test_pagination(self):
        self.create(); self.body['requestId'] = 'r2'; self.create()
        page = self.s.tool('dot_get_recent_requests', {'limit': 1})
        self.assertTrue(page['hasMore'])
        tail = self.s.tool('dot_get_recent_requests', {'sinceSequence': page['cursor']})
        self.assertEqual(tail['requests'][0]['requestId'], 'r2')
        self.assertFalse(tail['hasMore'])


if __name__ == '__main__':
    unittest.main()
