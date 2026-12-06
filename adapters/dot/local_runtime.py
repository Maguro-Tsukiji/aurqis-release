"""Local request storage plus metadata-only wake delivery. No listening port."""
import json
from pathlib import Path
import sys
from urllib.parse import urlsplit
from urllib.error import HTTPError, URLError
from urllib.request import Request, build_opener, HTTPRedirectHandler

from device_binding import load_binding, check_request, BindingError
from local_store import LocalStore, LocalStoreError
from image_attachments import normalize_attachments


class BoundLocalRelay:
    def __init__(self, binding_file, error_class):
        self.binding_file, self.error_class = binding_file, error_class
        self.binding = load_binding(binding_file)
        self.store = LocalStore(self.binding['databaseFile'], self.binding['sourceDeviceId'])

    def call(self, method, path, payload=None):
        try:
            current = load_binding(self.binding_file)
            if current != self.binding:
                raise BindingError('Device binding changed; restart only after review')
            if method == 'POST' and path == '/dot/requests':
                payload = dict(payload, sourceDeviceId=self.binding['sourceDeviceId'])
                check_request(self.binding, payload)
            return self.store.call(method, path, payload)
        except (BindingError, LocalStoreError) as e:
            raise self.error_class(getattr(e, 'kind', 'protocol_error'), str(e)) from None


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


def deliver_once(binding_file, url, token, limit=100):
    """Receipt is webhook delivery, NOT execution. Retry only the same stable wake ID."""
    parsed = urlsplit(url)
    if parsed.scheme != 'https' or not parsed.hostname or parsed.username or parsed.password or parsed.query or parsed.fragment:
        raise ValueError('Notifier URL must be HTTPS without credentials/query/fragment')
    if not token:
        raise ValueError('Notification credential is not configured')
    binding = load_binding(binding_file)
    store = LocalStore(binding['databaseFile'], binding['sourceDeviceId'])
    results = []
    try:
        for event in store.pending_notifications(limit=limit):
            data = event.get('data', event)
            payload = {'sourceDeviceId': binding['sourceDeviceId'], 'requestId': data['requestId'],
                       'eventId': event['eventId'], 'timestamp': event['timestamp'],
                       'expiresAt': event.get('expiresAt', data.get('expiresAt'))}
            if not payload['expiresAt']:
                raise ValueError('Notification expiry is missing')
            delivered = False
            diagnostic = {}
            try:
                req = Request(url.rstrip('/') + '/notify', data=json.dumps(payload).encode(), method='POST',
                              headers={'Authorization': 'Bearer ' + token, 'Content-Type': 'application/json',
                                       'User-Agent': 'AURQIS2-DotAdapter/1.0'})
                with build_opener(NoRedirect()).open(req, timeout=15) as response:
                    raw = response.read(16385)
                    if len(raw) > 16384:
                        raise ValueError('Oversized notifier response')
                    receipt = json.loads(raw)
                    if not isinstance(receipt, dict):
                        raise ValueError('Invalid notifier response')
                    delivered = receipt.get('eventId') == payload['eventId'] and receipt.get('status') == 'delivered'
                    if not delivered:
                        diagnostic = {'errorType': 'receipt_mismatch'}
            except HTTPError as error:
                diagnostic = {'errorType': 'http_error', 'httpStatus': error.code}
            except (TimeoutError, URLError):
                diagnostic = {'errorType': 'transport_error'}
            except (ValueError, UnicodeError):
                diagnostic = {'errorType': 'invalid_response'}
            except Exception:
                # Never log callback/credential/raw response, and never change the event ID.
                diagnostic = {'errorType': 'unexpected_error'}
            store.mark_notification_attempt(payload['eventId'], delivered)
            results.append({'eventId': payload['eventId'], 'webhookDelivered': delivered, 'executionConfirmed': False, **diagnostic})
    finally:
        store.close()
    return results


def local_tool(binding_file, observed_environment_id, source_device_id, name, arguments):
    if not observed_environment_id:
        raise BindingError('Attach the registered PC and supply the observed environment ID')
    binding = load_binding(binding_file, observed_environment_id)
    if source_device_id != binding['sourceDeviceId']:
        raise BindingError('Wake device does not match this local binding')
    if not Path(binding['databaseFile']).is_file():
        raise BindingError('Existing request database is missing; do not create or switch PCs')
    store = LocalStore(binding['databaseFile'], binding['sourceDeviceId'])
    try:
        if 'requestId' in arguments:
            request = store.tool('dot_get_request', {'requestId': arguments['requestId']})
            check_request(binding, request, require_existing=name in ('dot_claim_request', 'dot_request_approval'), allow_terminal_history=name == 'dot_get_request')
            if name == 'dot_complete_request' and 'attachments' in arguments and request['status'] not in ('completed', 'failed'):
                try:
                    normalize_attachments(arguments['attachments'], verify_files=True, cwd=request.get('context', {}).get('cwd'))
                except (ValueError, OSError):
                    raise BindingError('Invalid or unavailable local image attachment') from None
        result = store.tool(name, arguments)
        if name == 'dot_get_recent_requests':
            for request in result.get('requests', []):
                check_request(binding, request, require_existing=False, allow_terminal_history=True)
        return result
    finally:
        store.close()


def main():
    import argparse
    import os
    parser = argparse.ArgumentParser(description='Local dot request tools; does not execute project commands')
    parser.add_argument('--binding', required=True)
    sub = parser.add_subparsers(dest='operation', required=True)
    call = sub.add_parser('tool')
    call.add_argument('--environment-id', required=True)
    call.add_argument('--source-device-id', required=True)
    call.add_argument('--name', required=True)
    sub.add_parser('notify-once')
    args = parser.parse_args()
    try:
        if args.operation == 'tool':
            raw = sys.stdin.read(100001)
            if len(raw) > 100000:
                raise ValueError('Tool arguments too large')
            arguments = json.loads(raw)
            if not isinstance(arguments, dict):
                raise ValueError('Tool arguments must be an object')
            result = local_tool(args.binding, args.environment_id, args.source_device_id, args.name, arguments)
        else:
            result = deliver_once(args.binding, os.environ.get('AURQIS2_DOT_NOTIFY_URL', ''), os.environ.get('AURQIS2_DOT_NOTIFY_TOKEN', ''))
        print(json.dumps({'ok': True, 'result': result}, ensure_ascii=False))
        return 0
    except Exception:
        print(json.dumps({'ok': False, 'error': 'Local operation rejected or unavailable; inspect binding/state without retrying execution'}))
        return 1


if __name__ == '__main__':
    sys.exit(main())
