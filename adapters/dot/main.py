"""AURQIS2 dot bridge. No SDK, secret files, or direct model calls."""
import hashlib
import importlib.util
import json
import os
import re
from pathlib import Path
import sys
import threading
import time
from datetime import datetime, timezone
from urllib.error import HTTPError, URLError
from urllib.parse import urlsplit, quote
from urllib.request import Request, build_opener, HTTPRedirectHandler


# Also load when the adapter is imported by the standalone conformance runner.
_image_spec = importlib.util.spec_from_file_location('dot_image_attachments', Path(__file__).with_name('image_attachments.py'))
_images = importlib.util.module_from_spec(_image_spec)
_image_spec.loader.exec_module(_images)


def now():
    return datetime.now(timezone.utc).isoformat()


def digest(value):
    return hashlib.sha256(json.dumps(value, sort_keys=True, ensure_ascii=False, separators=(',', ':')).encode()).hexdigest()


class Error(Exception):
    def __init__(self, kind, detail):
        self.kind, self.detail = kind, detail
        super().__init__(detail)


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args, **kwargs):
        return None


class Relay:
    def __init__(self, url, token):
        self.url, self.token = url.rstrip('/'), token
        parsed = urlsplit(self.url)
        if (parsed.scheme != 'https' and not (parsed.scheme == 'http' and parsed.hostname in ('127.0.0.1', 'localhost', '::1'))) or parsed.username or parsed.password or parsed.query or parsed.fragment:
            raise Error('protocol_error', 'Relay URL must be HTTPS (HTTP only for loopback), without credentials/query/fragment')
        self.opener = build_opener(NoRedirect())

    def call(self, method, path, payload=None):
        if not self.token:
            raise Error('auth_missing', 'AURQIS2_DOT_HOST_TOKEN is not configured')
        req = Request(self.url + path, method=method, headers={'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}, data=None if payload is None else json.dumps(payload, ensure_ascii=False).encode())
        try:
            with self.opener.open(req, timeout=10) as response:
                raw = response.read(1048577)
                if len(raw) > 1048576:
                    raise Error('protocol_error', 'Relay response too large')
                return json.loads(raw)
        except HTTPError as e:
            kind = {401: 'auth_expired', 403: 'auth_expired', 404: 'not_found', 409: 'protocol_error', 400: 'protocol_error', 413: 'protocol_error', 429: 'rate_limited'}.get(e.code, 'unknown')
            raise Error(kind, 'Relay HTTP ' + str(e.code)) from None
        except (OSError, URLError, ValueError):
            # Never expose response bodies, token, URL or raw transport errors.
            raise Error('unknown', 'Relay transport/result unavailable; do not resend') from None


class State:
    """Exclusive process ownership + atomic, durable state. Corruption fails closed."""
    def __init__(self, root):
        root = Path(root)
        root.mkdir(parents=True, exist_ok=True)
        self.file = root / 'state.json'
        self.handle = open(root / 'state.lock', 'a+b')
        self.handle.seek(0)
        if os.name == 'nt':
            import msvcrt
            self.handle.write(b'0'); self.handle.flush(); self.handle.seek(0)
            try:
                msvcrt.locking(self.handle.fileno(), msvcrt.LK_NBLCK, 1)
            except OSError:
                self.handle.close()
                raise Error('busy', 'Another dot adapter owns this state directory') from None
        else:
            import fcntl
            try:
                fcntl.flock(self.handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError:
                self.handle.close()
                raise Error('busy', 'Another dot adapter owns this state directory') from None
        self.data = json.loads(self.file.read_text(encoding='utf-8')) if self.file.exists() else {'sessions': {}, 'operations': {}}
        if not isinstance(self.data.get('sessions'), dict) or not isinstance(self.data.get('operations'), dict):
            raise Error('protocol_error', 'Invalid saved state')

    def save(self):
        tmp = self.file.with_suffix('.tmp')
        with open(tmp, 'w', encoding='utf-8') as f:
            json.dump(self.data, f, ensure_ascii=False)
            f.flush(); os.fsync(f.fileno())
        os.replace(tmp, self.file)

    def close(self):
        self.handle.close()


class Adapter:
    def __init__(self, root, relay=None, sink=None, poll=2, timeout=1800, autostart=True):
        self.store = State(root)
        self.data = self.store.data
        self.relay, self.sink = relay, sink or (lambda event: None)
        self.lock = threading.RLock()
        self.poll, self.timeout, self.autostart = poll, timeout, autostart
        self.workers = set()
        self.shutdown = threading.Event()
        if autostart:
            recovered = False
            for s in self.data['sessions'].values():
                if s.get('active') and not s['closed']:
                    s['active']['recoveryOnly'] = True
                    recovered = True
            if recovered:
                self.store.save()  # Preserve recovery provenance before publishing events.
            for sid, s in self.data['sessions'].items():
                if s.get('active') and not s['closed']:
                    self.start(sid)

    def describe(self):
        model = {'id': 'dot-current', 'label': 'Dot (current configured model)', 'efforts': [], 'defaultEffort': None, 'isDefault': True}
        return {'protocolVersion': '1', 'adapter': {'id': 'chatgpt-dot', 'name': 'chatgpt-dot', 'version': '0.2.0'}, 'agent': {'displayName': 'chatgpt-dot'}, 'route': 'mcp', 'auth': {'kind': 'mcp-token', 'status': 'unknown' if self.relay else 'missing', 'detail': 'Relay credentials configured; Dot connection/subscription must be verified separately' if self.relay else 'Configure relay URL and host token'}, 'capabilities': {'canEdit': True, 'canPlan': False, 'canInterrupt': False, 'canResume': True, 'canStream': False, 'runsLocally': False, 'authKind': 'mcp-token', 'models': [model]}, 'limits': {'eventRetentionSec': 315360000, 'operationRetentionSec': 315360000, 'execConfinement': 'none', 'approvalTimeoutSec': 1800}}

    @staticmethod
    def string(p, key, maximum=10000, optional=False):
        v = p.get(key, '' if optional else None)
        if not isinstance(v, str) or (not optional and not v.strip()) or len(v) > maximum:
            raise Error('protocol_error', 'Invalid ' + key)
        return v

    def session(self, p):
        sid = self.string(p, 'sessionId', 160)
        if sid not in self.data['sessions']:
            raise Error('not_found', 'Unknown session')
        return sid, self.data['sessions'][sid]

    def emit(self, sid, event):
        s = self.data['sessions'][sid]
        active = s.get('active')
        if active and active.get('recoveryOnly') is True:
            event['recoveryOnly'] = True
        event.update(protocolVersion='1', sessionId=sid, seq=len(s['events']) + 1, at=now())
        s['events'].append(event)
        return event

    def start(self, sid):
        if not self.autostart or sid in self.workers:
            return
        self.workers.add(sid)
        threading.Thread(target=self.worker, args=(sid,), daemon=True).start()

    def handle(self, method, p):
        if not isinstance(p, dict):
            raise Error('protocol_error', 'params must be an object')
        with self.lock:
            if method == 'describe':
                description = self.describe()
                if hasattr(self.relay, 'binding'):
                    description['auth']['detail'] = 'Local device binding checked; current subscription and delivery status require an independent status check'
                    description['limits']['requestStorage'] = 'local-sqlite'
                return description
            if method == 'session.replay':
                _, s = self.session(p)
                n = p.get('fromSeq', 0)
                if type(n) is not int or n < 0 or n > len(s['events']):
                    raise Error('protocol_error', 'Invalid fromSeq')
                active = s.get('active') if not s['closed'] else None
                return {'protocolVersion': '1', 'events': s['events'][n:],
                        'activeTurnId': active['turnId'] if active else None,
                        'closed': bool(s['closed'])}
            if method not in ('session.create', 'session.send', 'session.resume', 'session.stop', 'approval.respond'):
                raise Error('protocol_error', 'Unsupported method')
            op = self.string(p, 'operationId', 200)
            fingerprint = digest([method, p])
            old = self.data['operations'].get(op)
            if old:
                if old['hash'] != fingerprint:
                    raise Error('protocol_error', 'operationId reused with different arguments')
                return old['result']
            events = []
            if method == 'approval.respond':
                aid = self.string(p, 'approvalId', 240)
                decision = p.get('decision')
                if decision not in ('allow', 'deny'):
                    raise Error('protocol_error', 'Invalid approval decision')
                message = self.string(p, 'message', optional=True)
                found = [(sid, s, s.get('active')) for sid, s in self.data['sessions'].items()
                         if s.get('active') and aid in s['active'].get('approvals', {})]
                if len(found) != 1:
                    raise Error('not_found', 'Unknown approval')
                sid, s, a = found[0]
                approval = a['approvals'][aid]
                if s['closed'] or time.time() >= min(a['deadline'], approval['deadline']) or approval.get('resolved'):
                    raise Error('not_found', 'Approval expired or resolved')
                intent = {'decision': decision, 'message': message}
                if approval.get('intent') and approval['intent'] != intent:
                    raise Error('protocol_error', 'Approval already has another decision')
                approval['intent'] = intent
                result = {'ok': True}
                self.data['operations'][op] = {'hash': fingerprint, 'result': result}
                self.store.save()
                self.start(sid)
                return result
            if method == 'session.create':
                sid = self.string(p, 'sessionId', 160)
                if not re.fullmatch(r'[A-Za-z0-9_.:-]{1,160}', sid):
                    raise Error('protocol_error', 'sessionId must use ASCII letters, digits, underscore, dot, colon or hyphen')
                if sid in self.data['sessions']:
                    raise Error('protocol_error', 'sessionId already exists')
                cwd = self.string(p, 'cwd', 4000)
                if not Path(cwd).is_dir():
                    raise Error('not_found', 'cwd does not exist')
                policy = p.get('permissionPolicy', {})
                if not isinstance(policy, dict) or policy.get('mode') not in ('read-only', 'edit') or policy.get('exec', 'none') not in ('none', 'on-request') or policy.get('approval') not in ('never', 'on-request'):
                    raise Error('protocol_error', 'Invalid policy: exec=allow is unsupported without cwd/network confinement')
                if p.get('role') not in ('research', 'edit', 'review', 'verify'):
                    raise Error('protocol_error', 'Invalid role')
                if p.get('model') not in (None, 'dot-current') or p.get('effort') not in (None, ''):
                    raise Error('protocol_error', 'Dot model/effort cannot be selected')
                approval_timeout = p.get('approvalTimeoutSec', 1800)
                if type(approval_timeout) is not int or not 1 <= approval_timeout <= 1800:
                    raise Error('protocol_error', 'approvalTimeoutSec must be an integer from 1 to 1800')
                text = self.string(p, 'initialPrompt', optional=True)
                memory = p.get('projectMemory')
                if memory is not None and (not isinstance(memory, dict) or not isinstance(memory.get('content'), str) or not isinstance(memory.get('version'), str) or len(memory['content']) > 10000):
                    raise Error('protocol_error', 'Invalid projectMemory')
                if not self.relay:
                    raise Error('auth_missing', 'Relay not configured')
                s = {'closed': False, 'active': None, 'events': [], 'history': [], 'context': {'cwd': cwd, 'role': p['role'], 'permissionPolicy': policy, 'approvalTimeoutSec': approval_timeout, 'projectMemory': memory, 'userMarker': '[[user]]', 'userMarkerMeaning': 'When a post or transcript attributes a message to [[user]], that author is the owner (the human user operating this app).'}}
                self.data['sessions'][sid] = s
                events.append(self.emit(sid, {'type': 'session.started', 'model': 'dot-current', 'effort': 'default', 'effortSource': 'requested-unverified'}))
            else:
                sid, s = self.session(p)
                text = ''
                if method in ('session.send', 'session.resume'):
                    if method == 'session.resume':
                        if not s['closed']:
                            raise Error('protocol_error', 'Session is open; use session.send')
                        if sid in self.workers:
                            raise Error('busy', 'Previous worker is settling; resume later with the same operationId')
                        previous = s.get('active')
                        if previous and previous.get('stage') != 'prepared':
                            prior = self.relay.call('GET', '/dot/requests/' + quote(previous['requestId'], safe=''))
                            if not isinstance(prior, dict) or any(prior.get(k) != previous[k] for k in ('requestId', 'sessionId', 'turnId')):
                                raise Error('protocol_error', 'Previous request correlation mismatch; cannot resume')
                            if prior.get('status') not in ('completed', 'failed', 'cancelled'):
                                raise Error('busy', 'Previous request is not terminal; reconcile it before starting a new turn')
                    elif s['closed']:
                        raise Error('not_found', 'Session is closed; use session.resume')
                    if s['active'] and method != 'session.resume':
                        raise Error('busy', 'A turn is already pending; do not resubmit')
                    text = self.string(p, 'text')
                else:
                    if not s['closed']:
                        if s['active']:
                            events.extend(self.end_approvals(sid, 'session_end'))
                            events.append(self.emit(sid, {'type': 'turn.failed', 'turnId': s['active']['turnId'], 'errorKind': 'interrupted', 'detail': 'Local delivery stopped; remote execution cannot be forcibly interrupted'}))
                        s['closed'] = True
                        events.append(self.emit(sid, {'type': 'session.completed'}))
            if text:
                rid = 'dot-' + digest(op)
                context = dict(s['context'], history=s['history'][-20:])
                pending = {'requestId': rid, 'sessionId': sid, 'turnId': rid, 'text': text, 'context': context, 'expiresAt': datetime.fromtimestamp(time.time() + self.timeout, timezone.utc).isoformat()}
                # Budget UTF-8 bytes (stricter than relay's 100k character limit).
                # Old history is explicitly marked as truncated, never silently reset.
                while len(json.dumps(pending, ensure_ascii=False).encode()) > 90000 and context['history']:
                    context['history'] = context['history'][2:]
                    context['historyTruncated'] = True
                if len(json.dumps(pending, ensure_ascii=False).encode()) > 90000:
                    if method == 'session.create':
                        del self.data['sessions'][sid]
                    raise Error('protocol_error', 'Prompt/context exceeds relay payload budget')
                if method == 'session.resume':
                    if s.get('active'):
                        s.setdefault('endedTurns', []).append(s['active'])
                    s['active'] = None
                    s['closed'] = False
                    events.append(self.emit(sid, {'type': 'session.started', 'resumed': True, 'model': 'dot-current', 'effort': 'default', 'effortSource': 'requested-unverified'}))
                s['active'] = dict(pending, stage='prepared', deadline=time.time() + self.timeout)
            result = {'ok': True}
            self.data['operations'][op] = {'hash': fingerprint, 'result': result}
            self.store.save()  # Persist acceptance before remote dispatch/event publication.
            for event in events:
                self.sink(event)
            if s.get('active'):
                if s['closed']:
                    # Cancellation is best-effort; never claim it stopped a running Dot.
                    if not s['active'].get('recoveryOnly'):
                        threading.Thread(target=self.cancel, args=(s['active']['requestId'],), daemon=True).start()
                else:
                    self.start(sid)
            return result

    def end_approvals(self, sid, by):
        s = self.data['sessions'][sid]
        events = []
        for aid, approval in (s.get('active') or {}).get('approvals', {}).items():
            if not approval.get('resolved'):
                approval['resolved'] = True
                events.append(self.emit(sid, {'type': 'approval.resolved', 'turnId': s['active']['turnId'], 'approvalId': aid, 'decision': 'deny', 'by': by}))
        return events

    def sync_approvals(self, sid, reply):
        s = self.data['sessions'][sid]; a = s['active']
        items = reply.get('approvals', [])
        if not isinstance(items, list) or len(items) > 100:
            raise Error('protocol_error', 'Invalid approval list')
        saved = a.setdefault('approvals', {})
        events = []
        for item in items:
            if not isinstance(item, dict):
                raise Error('protocol_error', 'Invalid approval')
            aid = self.string(item, 'approvalId', 240)
            if item.get('kind') not in ('tool', 'other') or item.get('status') not in ('pending', 'resolved'):
                raise Error('protocol_error', 'Invalid approval state')
            try:
                deadline = datetime.fromisoformat(self.string(item, 'expiresAt').replace('Z', '+00:00')).timestamp()
            except (ValueError, TypeError):
                raise Error('protocol_error', 'Invalid approval expiry') from None
            summary = self.string(item, 'summary')
            detail = self.string(dict(item, detail=item.get('detail') or ''), 'detail', optional=True)
            if any(aid in (other.get('active') or {}).get('approvals', {}) for key, other in self.data['sessions'].items() if key != sid):
                raise Error('protocol_error', 'Approval ID collision')
            immutable = {'kind': item['kind'], 'summary': summary, 'detail': detail}
            old = saved.get(aid)
            if old and (old['content'] != immutable or old['deadline'] != deadline):
                raise Error('protocol_error', 'Approval content changed')
            if old and old.get('localExpired'):
                # UI wait is over. A previously accepted remote allow may already have run;
                # do not reopen/replay it or claim cancellation of that operation.
                continue
            if not old:
                old = saved[aid] = {'content': immutable, 'resolved': False, 'deadline': deadline}
                events.append(self.emit(sid, dict(type='approval.requested', turnId=a['turnId'], approvalId=aid, choices=['allow', 'deny'], **immutable)))
            if item['status'] == 'resolved':
                if item.get('decision') not in ('allow', 'deny'):
                    raise Error('protocol_error', 'Invalid resolved decision')
                if item.get('by') not in ('host', 'timeout', 'session_end'):
                    raise Error('protocol_error', 'Invalid resolution source')
                if old.get('decision') and old['decision'] != item['decision']:
                    raise Error('protocol_error', 'Approval decision changed')
                if not old['resolved']:
                    old['decision'] = item['decision']
                    old['resolved'] = True
                    events.append(self.emit(sid, {'type': 'approval.resolved', 'turnId': a['turnId'], 'approvalId': aid, 'decision': item['decision'], 'by': item.get('by', 'host')}))
            elif old['resolved']:
                raise Error('protocol_error', 'Resolved approval returned to pending')
            elif not old['resolved'] and s['context']['permissionPolicy']['approval'] == 'never':
                old['intent'] = {'decision': 'deny', 'message': 'Session policy never permits approval requests'}
        self.store.save()
        for event in events:
            self.sink(event)

    def cancel(self, rid):
        try:
            self.relay.call('POST', '/dot/requests/' + quote(rid, safe='') + '/cancel', {})
        except Error:
            pass

    def tick(self, sid):
        with self.lock:
            s = self.data['sessions'][sid]
            a = s.get('active')
            if s['closed'] or not a:
                return False
            deadline_elapsed = time.time() > a['deadline']
            # An accepted result can already exist after a process outage. Reconcile
            # the original ID once before timing out; never POST expired work.
            if deadline_elapsed and a['stage'] == 'prepared' and not a.get('recoveryOnly'):
                self.fail(sid, 'timeout', 'Reply not confirmed before deadline. Do not resend; inspect original relay request.')
                return False
            expired_events = []
            for aid, approval in a.get('approvals', {}).items():
                if not approval.get('resolved') and time.time() >= approval['deadline']:
                    approval.update(resolved=True, localExpired=True, decision='deny')
                    expired_events.append(self.emit(sid, {'type': 'approval.resolved', 'turnId': a['turnId'], 'approvalId': aid, 'decision': 'deny', 'by': 'timeout'}))
            if expired_events:
                self.store.save()
                for event in expired_events:
                    self.sink(event)
            path = '/dot/requests/' + quote(a['requestId'], safe='')
            if a['stage'] == 'prepared' and not a.get('recoveryOnly'):
                a['stage'] = 'dispatching'
                self.store.save() # Even a crash here is treated as unknown, not retried.
                payload = {k: a[k] for k in ('requestId', 'sessionId', 'turnId', 'text', 'context', 'expiresAt')}
                action = 'POST'
            else:
                payload, action = None, 'GET'
            response_intent = None
            if action == 'GET' and not a.get('recoveryOnly') and not deadline_elapsed and a.pop('approval_synced', False):
                for aid, approval in a.get('approvals', {}).items():
                    if approval.get('intent') and not approval.get('resolved'):
                        response_intent = (aid, dict(approval['intent']))
                        break
        if response_intent:
            try:
                self.relay.call('POST', path + '/approvals/' + quote(response_intent[0], safe='') + '/respond', response_intent[1])
            except Error:
                # Unknown decision response is reconciled with GET, never interpreted as approval.
                pass
        try:
            reply = self.relay.call(action, '/dot/requests' if action == 'POST' else path, payload)
        except Error as e:
            with self.lock:
                if s.get('active') is not a:
                    return False
                if s['closed']:
                    if action == 'POST':
                        threading.Thread(target=self.cancel, args=(a['requestId'],), daemon=True).start()
                    return False
                if e.kind in ('auth_missing', 'auth_expired', 'protocol_error'):
                    self.fail(sid, e.kind, e.detail)
                    return False
                if deadline_elapsed:
                    self.fail(sid, 'timeout', 'Reply not confirmed before deadline. Do not resend; inspect original relay request.')
                    return False
                # Unknown POST/404 GET: poll original ID only, never POST again.
                a['stage'] = 'unknown'
                self.store.save()
                return True
        with self.lock:
            if s.get('active') is not a:
                return False
            if s['closed']:
                if action == 'POST':
                    threading.Thread(target=self.cancel, args=(a['requestId'],), daemon=True).start()
                return False
            if not isinstance(reply, dict) or any(reply.get(k) != a[k] for k in ('requestId', 'sessionId', 'turnId')):
                self.fail(sid, 'protocol_error', 'Relay response correlation mismatch')
                return False
            if reply.get('stopRequested') is True:
                self.fail(sid, 'interrupted', 'Relay stop requested; remote operation may already be running')
                return False
            try:
                self.sync_approvals(sid, reply)
            except Error as e:
                self.fail(sid, e.kind, e.detail)
                return False
            a['approval_synced'] = True
            status = reply.get('status')
            if status == 'completed':
                if any(not ap.get('resolved') for ap in a.get('approvals', {}).values()):
                    self.fail(sid, 'protocol_error', 'Completed with pending approval')
                    return False
                result = reply.get('result')
                if not isinstance(result, dict) or not isinstance(result.get('text'), str) or len(result['text']) > 10000:
                    self.fail(sid, 'protocol_error', 'Invalid completed result')
                    return False
                text = result['text']
                message = {'type': 'message.completed', 'turnId': a['turnId'], 'text': text}
                # Only the verified same-PC local store can name host image files.
                # Remote relay text must never cause the host to read local files.
                if hasattr(self.relay, 'binding'):
                    try:
                        text, attachments = _images.merge_result_images(text, result.get('attachments'), s['context']['cwd'])
                    except (ValueError, OSError):
                        self.fail(sid, 'protocol_error', 'Invalid or unavailable local image result; do not resend')
                        return False
                    message['text'] = text
                    if attachments:
                        message['attachments'] = attachments
                events = [self.emit(sid, message), self.emit(sid, {'type': 'turn.completed', 'turnId': a['turnId'], 'finalText': text})]
                s['history'] = (s['history'] + [{'role': 'user', 'text': a['text']}, {'role': 'assistant', 'text': text}])[-20:]
                s['active'] = None
                self.store.save()
                for event in events:
                    self.sink(event)
                return False
            if status in ('failed', 'cancelled'):
                self.fail(sid, 'interrupted' if status == 'cancelled' else 'unknown', 'Relay request ' + status)
                return False
            if status not in ('pending', 'claimed'):
                self.fail(sid, 'protocol_error', 'Unknown relay request state')
                return False
            if deadline_elapsed:
                self.fail(sid, 'timeout', 'Reply not confirmed before deadline. Do not resend; inspect original relay request.')
                return False
            a['stage'] = status
            self.store.save()
            return True

    def fail(self, sid, kind, detail):
        s = self.data['sessions'][sid]
        events = self.end_approvals(sid, 'timeout' if kind == 'timeout' else 'session_end') + [self.emit(sid, {'type': 'turn.failed', 'turnId': s['active']['turnId'], 'errorKind': kind, 'detail': detail}), self.emit(sid, {'type': 'session.failed', 'errorKind': kind, 'detail': detail})]
        s['closed'] = True
        self.store.save()
        if kind == 'timeout' and not s['active'].get('recoveryOnly'):
            threading.Thread(target=self.cancel, args=(s['active']['requestId'],), daemon=True).start()
        for event in events:
            self.sink(event)

    def worker(self, sid):
        try:
            while not self.shutdown.is_set() and self.tick(sid):
                self.shutdown.wait(self.poll)
        except Exception:
            # Fail closed on local persistence failure. No remote retry or raw logging.
            self.shutdown.set()
            os._exit(1)
        finally:
            with self.lock:
                self.workers.discard(sid)
                # A send may have arrived after previous tick but before worker exit.
                s = self.data['sessions'][sid]
                if not self.shutdown.is_set() and not s['closed'] and s.get('active'):
                    self.start(sid)


def main():
    for stream in (sys.stdin, sys.stdout, sys.stderr):
        if hasattr(stream, 'reconfigure'):
            stream.reconfigure(encoding='utf-8', newline='\n')
    output_lock = threading.Lock()
    def output(obj):
        with output_lock:
            print(json.dumps(dict(jsonrpc='2.0', protocolVersion='1', **obj), ensure_ascii=False), flush=True)
    url, token = os.getenv('AURQIS2_DOT_RELAY_URL', ''), os.getenv('AURQIS2_DOT_HOST_TOKEN', '')
    binding_file = os.getenv('AURQIS2_DOT_LOCAL_BINDING', '')
    root = os.getenv('AURQIS2_DOT_STATE_DIR') or str(Path(os.getenv('LOCALAPPDATA', str(Path.home()))) / 'aurqis2' / 'adapters' / 'dot')
    try:
        if binding_file:
            if url or token:
                raise Error('protocol_error', 'Select local or remote relay mode, never both')
            from local_runtime import BoundLocalRelay, deliver_once
            relay = BoundLocalRelay(binding_file, Error)
        else:
            relay = Relay(url, token) if url and token else None
        adapter = Adapter(root, relay, lambda event: output({'method': 'event', 'params': event}))
        if binding_file:
            notify_url, notify_token = os.getenv('AURQIS2_DOT_NOTIFY_URL', ''), os.getenv('AURQIS2_DOT_NOTIFY_TOKEN', '')
            if notify_url and notify_token:
                def notifications():
                    while not adapter.shutdown.is_set():
                        try:
                            deliver_once(binding_file, notify_url, notify_token)
                        except Exception:
                            pass # Durable local outbox survives; no secrets/raw failures on stdout.
                        adapter.shutdown.wait(60)
                threading.Thread(target=notifications, daemon=True).start()
    except Exception:
        print('Dot adapter initialization failed; check configuration/state ownership.', file=sys.stderr)
        return 1
    for line in sys.stdin:
        req = {}
        try:
            if len(line) > 1048576:
                raise Error('protocol_error', 'Request too large')
            req = json.loads(line)
            if not isinstance(req, dict) or req.get('jsonrpc') != '2.0' or req.get('protocolVersion') != '1' or 'id' not in req:
                raise Error('protocol_error', 'Expected versioned JSON-RPC request with id')
            result = adapter.handle(req.get('method'), req.get('params', {}))
            output({'id': req['id'], 'result': result})
        except (Error, ValueError, TypeError) as e:
            kind = e.kind if isinstance(e, Error) else 'protocol_error'
            detail = e.detail if isinstance(e, Error) else 'Invalid JSON request'
            output({'id': req.get('id') if isinstance(req, dict) else None, 'error': {'code': -32601 if detail == 'Unsupported method' else -32000, 'message': detail, 'data': {'errorKind': kind}}})
        except Exception:
            print('Dot adapter state failure; stopping without retry.', file=sys.stderr)
            return 1
    adapter.shutdown.set()
    return 0


if __name__ == '__main__':
    sys.exit(main())
