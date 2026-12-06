import json
from pathlib import Path
import platform
import sys
import tempfile
import unittest
from datetime import datetime, timedelta, timezone

sys.path.insert(0, str(Path(__file__).parents[1]))
from image_attachments import merge_result_images, normalize_attachments, MAX_BYTES
from local_store import LocalStore, LocalStoreError
from local_runtime import local_tool
from device_binding import BindingError


class ImageTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.root = Path(self.temp.name)
        self.cwd = self.root / 'work'; self.cwd.mkdir()
        self.image = self.cwd / 'sample.png'
        self.image.write_bytes(b'\x89PNG\r\n\x1a\nfixture')
        self.attachment = {'name': 'sample.png', 'path': str(self.image)}

    def tearDown(self):
        self.temp.cleanup()

    def test_explicit_and_markdown_merge_deduplicate(self):
        text, items = merge_result_images('hello\n![sample](sample.png)', [self.attachment], str(self.cwd))
        self.assertEqual(text, 'hello')
        self.assertEqual(items, [dict(self.attachment, mime='image/png')])

    def test_bad_or_external_markdown_remains_visible(self):
        self.root.joinpath('outside.png').write_bytes(self.image.read_bytes())
        for reference in ('https://example.com/x.png', '//server/share/x.png', '../outside.png', 'missing.png'):
            text = f'![image]({reference})'
            self.assertEqual(merge_result_images(text, cwd=str(self.cwd)), (text, []))
        with self.assertRaises(ValueError):
            merge_result_images('', [{'name': 'outside.png', 'path': str(self.root / 'outside.png')}], str(self.cwd))

    def test_invalid_format_count_magic_size(self):
        for items in ([self.attachment] * 7, [{'name': 'x', 'path': 'https://example.com/x.png'}],
                      [dict(self.attachment, mime='image/jpeg')], [dict(self.attachment, unexpected=True)]):
            with self.assertRaises(ValueError):
                normalize_attachments(items, verify_files=True, cwd=self.cwd)
        self.image.write_bytes(b'not an image')
        with self.assertRaises(ValueError):
            normalize_attachments([self.attachment], verify_files=True)

    def test_symlink_cannot_escape_cwd(self):
        outside = self.root / 'outside.png'; outside.write_bytes(self.image.read_bytes())
        link = self.cwd / 'link.png'
        try:
            link.symlink_to(outside)
        except OSError:
            self.skipTest('Platform does not permit fixture symlinks')
        with self.assertRaises(ValueError):
            merge_result_images('', [{'name': 'link.png', 'path': str(link)}], str(self.cwd))
    def test_oversized_image_rejected(self):
        with self.image.open('wb') as stream:
            stream.write(b'\x89PNG\r\n\x1a\n'); stream.truncate(MAX_BYTES + 1)
        with self.assertRaises(ValueError):
            normalize_attachments([self.attachment], verify_files=True)

    def test_claimed_result_readback_idempotency_and_outbox_privacy(self):
        identity = self.root / 'device-id'; identity.write_text('fixture')
        binding = self.root / 'binding.json'
        db = self.root / 'requests.sqlite'
        binding.write_text(json.dumps({'version': 1, 'sourceDeviceId': 'fixture-device',
            'environmentId': 'fixture-env', 'hostname': platform.node(), 'identityFile': str(identity),
            'identityValue': 'fixture', 'databaseFile': str(db), 'allowedRoots': [str(self.cwd)]}))
        def tool(name, args):
            return local_tool(binding, 'fixture-env', 'fixture-device', name, args)
        store = LocalStore(db, 'fixture-device')
        try:
            store.call('POST', '/dot/requests', {'requestId': 'r', 'sessionId': 's', 'turnId': 't',
                'text': 'fixture', 'context': {'cwd': str(self.cwd)},
                'expiresAt': (datetime.now(timezone.utc) + timedelta(minutes=5)).isoformat()})
            self.assertNotIn(str(self.image), json.dumps(store.pending_notifications()))
            args = {'requestId': 'r', 'claimId': 'claim', 'text': 'done', 'attachments': [self.attachment]}
            with self.assertRaises(LocalStoreError):
                tool('dot_complete_request', args)
            self.assertTrue(tool('dot_claim_request', {'requestId': 'r', 'claimId': 'claim'})['acquired'])
            with self.assertRaises(BindingError):
                tool('dot_complete_request', dict(args, attachments=[{'name': 'x.png', 'path': str(self.cwd / 'missing.png')}]))
            result = tool('dot_complete_request', args)
            self.assertEqual(result['result']['attachments'][0]['mime'], 'image/png')
            self.image.unlink()  # Exact retry reads durable result, never re-executes work.
            self.assertEqual(tool('dot_complete_request', args)['result'], result['result'])
            with self.assertRaises(LocalStoreError):
                tool('dot_complete_request', dict(args, attachments=[]))
            self.assertFalse(store.pending_notifications())
        finally:
            store.close()


if __name__ == '__main__':
    unittest.main()
