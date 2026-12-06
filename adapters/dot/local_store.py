"""Local-only durable dot requests. No sockets, credentials, or command execution."""
import hashlib
import json
import re
import sqlite3
import threading
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import unquote
try:
    from image_attachments import normalize_attachments
except ModuleNotFoundError:
    # Also support standalone importlib-based adapter conformance runners.
    import importlib.util
    _spec = importlib.util.spec_from_file_location('dot_image_attachments', Path(__file__).with_name('image_attachments.py'))
    _images = importlib.util.module_from_spec(_spec)
    _spec.loader.exec_module(_images)
    normalize_attachments = _images.normalize_attachments


class LocalStoreError(Exception):
    def __init__(self, kind, detail):
        self.kind, self.detail = kind, detail
        super().__init__(detail)


def stamp(value=None):
    if value is None:
        value = datetime.now(timezone.utc)
    if isinstance(value, str):
        try:
            value = datetime.fromisoformat(value.replace('Z', '+00:00'))
        except ValueError:
            raise LocalStoreError('protocol_error', 'Invalid timestamp') from None
    if value.tzinfo is None:
        raise LocalStoreError('protocol_error', 'Timestamp requires timezone')
    return value.astimezone(timezone.utc).isoformat(timespec='milliseconds')


def canonical(value):
    return json.dumps(value, ensure_ascii=False, sort_keys=True, separators=(',', ':'), allow_nan=False)


def valid_id(value):
    return isinstance(value, str) and re.fullmatch(r'[A-Za-z0-9_.:-]{1,160}', value) is not None


def require(ok, detail, kind='protocol_error'):
    if not ok:
        raise LocalStoreError(kind, detail)


class LocalStore:
    def __init__(self, db_path, source_device_id):
        require(valid_id(source_device_id), 'Invalid source device ID')
        path = Path(db_path)
        path.parent.mkdir(parents=True, exist_ok=True)
        self.device_id = source_device_id
        self.lock = threading.RLock()
        self.db = sqlite3.connect(path, timeout=10, isolation_level=None, check_same_thread=False)
        self.db.row_factory = sqlite3.Row
        self.db.execute('PRAGMA foreign_keys=ON')
        self.db.execute('PRAGMA synchronous=FULL')
        try:
            with self.tx():
                self.db.execute('CREATE TABLE IF NOT EXISTS local_meta (key TEXT PRIMARY KEY,value TEXT NOT NULL)')
                existing = self.db.execute("SELECT value FROM local_meta WHERE key='sourceDeviceId'").fetchone()
                require(existing is None or existing[0] == source_device_id, 'Database belongs to another device')
                self.db.execute("INSERT OR IGNORE INTO local_meta VALUES ('sourceDeviceId',?)", (source_device_id,))
                self.db.execute('CREATE TABLE IF NOT EXISTS requests (sequence INTEGER PRIMARY KEY AUTOINCREMENT, request_id TEXT NOT NULL UNIQUE, body TEXT NOT NULL, status TEXT NOT NULL, claim_id TEXT, result TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL)')
                self.db.execute('CREATE TABLE IF NOT EXISTS cancellations (request_id TEXT PRIMARY KEY)')
                self.db.execute('CREATE TABLE IF NOT EXISTS approvals (approval_id TEXT PRIMARY KEY,request_id TEXT NOT NULL,claim_id TEXT NOT NULL,kind TEXT NOT NULL,summary TEXT NOT NULL,detail TEXT,status TEXT NOT NULL,decision TEXT,resolved_by TEXT,message TEXT,expires_at TEXT NOT NULL,created_at TEXT NOT NULL,updated_at TEXT NOT NULL)')
                self.db.execute('CREATE TABLE IF NOT EXISTS outbox (event_id TEXT PRIMARY KEY,request_id TEXT NOT NULL,approval_id TEXT,payload TEXT NOT NULL,attempts INTEGER NOT NULL DEFAULT 0,last_attempt TEXT,last_delivered INTEGER)')
        except Exception:
            self.db.close()
            raise

    @contextmanager
    def tx(self):
        with self.lock:
            self.db.execute('BEGIN IMMEDIATE')
            try:
                yield
                self.db.execute('COMMIT')
            except BaseException:
                self.db.execute('ROLLBACK')
                raise

    def close(self):
        with self.lock:
            self.db.close()

    def _row(self, rid):
        row = self.db.execute('SELECT * FROM requests WHERE request_id=?', (rid,)).fetchone()
        require(row is not None, 'Request not found', 'not_found')
        return row

    def _stopped(self, rid):
        return self.db.execute('SELECT 1 FROM cancellations WHERE request_id=?', (rid,)).fetchone() is not None

    def _view(self, row, detailed=False):
        result = dict(json.loads(row['body']), status=row['status'], sequence=row['sequence'], createdAt=row['created_at'], updatedAt=row['updated_at'])
        if row['result'] is not None:
            result['result'] = json.loads(row['result'])
        if detailed:
            result['stopRequested'] = self._stopped(row['request_id'])
            result['approvals'] = [dict(approvalId=a['approval_id'], kind=a['kind'], summary=a['summary'], detail=a['detail'], status=a['status'], decision=a['decision'], by=a['resolved_by'], message=a['message'], expiresAt=a['expires_at'], createdAt=a['created_at'], updatedAt=a['updated_at']) for a in self.db.execute('SELECT * FROM approvals WHERE request_id=? ORDER BY created_at,approval_id', (row['request_id'],))]
        return result

    def _queue(self, row, approval_id=None):
        body = json.loads(row['body'])
        identity = canonical([self.device_id, row['request_id'], approval_id])
        eid = 'dot_local_' + hashlib.sha256(identity.encode()).hexdigest()
        payload = {'eventId': eid, 'name': 'dot.request.created', 'timestamp': stamp(), 'expiresAt': body['expiresAt'], 'data': {'sourceDeviceId': self.device_id, 'requestId': row['request_id'], 'sessionId': body['sessionId'], 'turnId': body['turnId'], 'sequence': row['sequence']}, 'cursor': None}
        if approval_id is not None:
            payload['data']['approvalId'] = approval_id
        self.db.execute('INSERT OR IGNORE INTO outbox(event_id,request_id,approval_id,payload) VALUES (?,?,?,?)', (eid, row['request_id'], approval_id, canonical(payload)))

    def _expire(self):
        now = stamp()
        self.db.execute("UPDATE requests SET status='cancelled',updated_at=? WHERE status='pending' AND json_extract(body,'$.expiresAt')<=?", (now, now))
        for a in self.db.execute("SELECT * FROM approvals WHERE status='pending'").fetchall():
            row = self._row(a['request_id'])
            stopped = self._stopped(a['request_id'])
            if stopped or a['expires_at'] <= now or json.loads(row['body'])['expiresAt'] <= now:
                self.db.execute("UPDATE approvals SET status='resolved',decision='deny',resolved_by=?,updated_at=? WHERE approval_id=?", ('session_end' if stopped else 'timeout', now, a['approval_id']))
                if not stopped and row['status'] == 'claimed' and json.loads(row['body'])['expiresAt'] > now:
                    self._queue(row, a['approval_id'])

    def call(self, method, path, payload=None):
        with self.tx():
            self._expire()
            if method == 'GET' and path == '/dot/status':
                return {'ok': True, 'sourceDeviceId': self.device_id, 'service': 'dot-local-store'}
            if method == 'POST' and path == '/dot/requests':
                require(isinstance(payload, dict), 'Invalid request')
                a = dict(payload)
                require(set(a) <= {'requestId', 'sessionId', 'turnId', 'text', 'context', 'expiresAt', 'sourceDeviceId'}, 'Unknown request fields')
                require(all(valid_id(a.get(k)) for k in ('requestId', 'sessionId', 'turnId')), 'Invalid request IDs')
                require(isinstance(a.get('text'), str) and len(a['text']) <= 50000, 'Invalid request text')
                require('context' not in a or isinstance(a['context'], dict), 'Invalid context')
                require(a.get('sourceDeviceId', self.device_id) == self.device_id, 'Wrong source device')
                require(isinstance(a.get('expiresAt'), str), 'Missing expiry')
                a['expiresAt'] = stamp(a['expiresAt'])
                a['sourceDeviceId'] = self.device_id
                body = canonical(a)
                require(len(body.encode()) <= 100000, 'Request too large')
                now = stamp()
                status = 'cancelled' if self._stopped(a['requestId']) or a['expiresAt'] <= now else 'pending'
                inserted = self.db.execute('INSERT OR IGNORE INTO requests(request_id,body,status,created_at,updated_at) VALUES(?,?,?,?,?)', (a['requestId'], body, status, now, now)).rowcount
                row = self._row(a['requestId'])
                require(row['body'] == body, 'Idempotency conflict')
                if inserted and status == 'pending':
                    self._queue(row)
                return self._view(row)
            match = re.fullmatch(r'/dot/requests/([^/]+)(/cancel|/approvals/([^/]+)/respond)?', path)
            require(match is not None, 'Unknown local route')
            rid = unquote(match[1]); require(valid_id(rid), 'Invalid request ID')
            if method == 'POST' and match[2] == '/cancel':
                self.db.execute('INSERT OR IGNORE INTO cancellations VALUES (?)', (rid,))
                changed = self.db.execute("UPDATE requests SET status='cancelled',updated_at=? WHERE request_id=? AND status='pending'", (stamp(), rid)).rowcount
                self._expire()
                row = self.db.execute('SELECT * FROM requests WHERE request_id=?', (rid,)).fetchone()
                # A stop tombstone is durable even when claimed work cannot be interrupted.
                return {'cancelled': row is None or bool(changed) or row['status'] == 'cancelled', 'requestId': rid, 'request': self._view(row) if row else None}
            row = self._row(rid)
            if method == 'GET' and not match[2]:
                return self._view(row, True)
            if method == 'POST' and match[3]:
                aid = unquote(match[3]); require(valid_id(aid), 'Invalid approval ID')
                require(isinstance(payload, dict) and set(payload) <= {'decision', 'message'} and payload.get('decision') in ('allow', 'deny') and ('message' not in payload or isinstance(payload['message'], str) and len(payload['message']) <= 10000), 'Invalid approval decision')
                ap = self.db.execute('SELECT * FROM approvals WHERE approval_id=? AND request_id=?', (aid, rid)).fetchone()
                require(ap is not None, 'Approval not found', 'not_found')
                if ap['status'] == 'pending':
                    require(row['status'] == 'claimed' and not self._stopped(rid) and json.loads(row['body'])['expiresAt'] > stamp() and ap['expires_at'] > stamp(), 'Request or approval inactive')
                    self.db.execute("UPDATE approvals SET status='resolved',decision=?,message=?,resolved_by='host',updated_at=? WHERE approval_id=?", (payload['decision'], payload.get('message'), stamp(), aid))
                    self._queue(row, aid)
                else:
                    require(ap['resolved_by'] == 'host' and ap['decision'] == payload['decision'] and ap['message'] == payload.get('message'), 'Approval conflict or expired')
                return self._view(row, True)
            raise LocalStoreError('protocol_error', 'Unknown local route')

    def tool(self, name, args):
        require(isinstance(args, dict), 'Invalid tool arguments')
        with self.tx():
            self._expire()
            if name == 'dot_get_recent_requests':
                since, limit = args.get('sinceSequence', 0), args.get('limit', 50)
                require(type(since) is int and since >= 0 and type(limit) is int and 1 <= limit <= 100, 'Invalid pagination')
                rows = self.db.execute('SELECT * FROM requests WHERE sequence>? ORDER BY sequence LIMIT ?', (since, limit + 1)).fetchall()
                return {'requests': [self._view(r) for r in rows[:limit]], 'cursor': rows[:limit][-1]['sequence'] if rows else since, 'hasMore': len(rows) > limit}
            rid = args.get('requestId'); require(valid_id(rid), 'Invalid request ID')
            row = self._row(rid)
            if name == 'dot_get_request':
                return self._view(row, True)
            cid = args.get('claimId'); require(valid_id(cid), 'Invalid claim ID')
            if name == 'dot_claim_request':
                changed = self.db.execute("UPDATE requests SET status='claimed',claim_id=?,updated_at=? WHERE request_id=? AND status='pending' AND json_extract(body,'$.expiresAt')>? AND NOT EXISTS(SELECT 1 FROM cancellations WHERE request_id=?)", (cid, stamp(), rid, stamp(), rid)).rowcount
                return {'acquired': bool(changed), 'request': self._view(self._row(rid))}
            if name == 'dot_complete_request':
                status, text = args.get('status', 'completed'), args.get('text')
                require(status in ('completed', 'failed') and isinstance(text, str) and len(text) <= 10000, 'Invalid result')
                result_value = {'text': text}
                if 'attachments' in args:
                    try:
                        result_value['attachments'] = normalize_attachments(args['attachments'])
                    except ValueError:
                        raise LocalStoreError('protocol_error', 'Invalid image attachments') from None
                result = canonical(result_value)
                if row['status'] in ('completed', 'failed'):
                    require(row['claim_id'] == cid and row['status'] == status and row['result'] == result, 'Result conflict')
                else:
                    require(row['status'] == 'claimed' and row['claim_id'] == cid, 'Request not claimed')
                    require(not self.db.execute("SELECT 1 FROM approvals WHERE request_id=? AND status='pending'", (rid,)).fetchone(), 'Approval pending')
                    self.db.execute('UPDATE requests SET status=?,result=?,updated_at=? WHERE request_id=?', (status, result, stamp(), rid))
                return self._view(self._row(rid))
            if name == 'dot_request_approval':
                aid = args.get('approvalId'); require(valid_id(aid), 'Invalid approval ID')
                require(args.get('kind') in ('tool', 'other') and isinstance(args.get('summary'), str) and 1 <= len(args['summary']) <= 500 and ('detail' not in args or isinstance(args['detail'], str) and len(args['detail']) <= 10000), 'Invalid approval')
                ap = self.db.execute('SELECT * FROM approvals WHERE approval_id=?', (aid,)).fetchone()
                if ap:
                    require((ap['request_id'], ap['claim_id'], ap['kind'], ap['summary'], ap['detail']) == (rid, cid, args['kind'], args['summary'], args.get('detail')), 'Approval conflict')
                    return self._view(row, True)
                body = json.loads(row['body']); context = body.get('context', {})
                require(row['status'] == 'claimed' and row['claim_id'] == cid and not self._stopped(rid) and body['expiresAt'] > stamp(), 'Request inactive')
                seconds = context.get('approvalTimeoutSec', 1800)
                require(type(seconds) is int and 1 <= seconds <= 1800, 'Invalid approval timeout')
                expiry = min(body['expiresAt'], stamp(datetime.now(timezone.utc) + timedelta(seconds=seconds)))
                now = stamp(); deny = context.get('permissionPolicy', {}).get('approval') == 'never'
                self.db.execute('INSERT INTO approvals VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)', (aid, rid, cid, args['kind'], args['summary'], args.get('detail'), 'resolved' if deny else 'pending', 'deny' if deny else None, 'policy' if deny else None, None, expiry, now, now))
                if deny:
                    self._queue(row, aid)
                return self._view(row, True)
            raise LocalStoreError('protocol_error', 'Unknown local tool')

    def pending_notifications(self, limit=100):
        require(type(limit) is int and 1 <= limit <= 100, 'Invalid outbox limit')
        with self.tx():
            self._expire()
            rows = self.db.execute("SELECT o.payload FROM outbox o JOIN requests r ON r.request_id=o.request_id WHERE json_extract(r.body,'$.expiresAt')>? AND NOT EXISTS(SELECT 1 FROM cancellations c WHERE c.request_id=r.request_id) AND ((o.approval_id IS NULL AND r.status='pending') OR (o.approval_id IS NOT NULL AND r.status='claimed')) ORDER BY COALESCE(o.last_attempt,''),o.event_id LIMIT ?", (stamp(), limit)).fetchall()
            return [json.loads(r[0]) for r in rows]

    def mark_notification_attempt(self, event_id, delivered):
        require(type(delivered) is bool, 'Invalid delivery status')
        with self.tx():
            require(self.db.execute('UPDATE outbox SET attempts=attempts+1,last_attempt=?,last_delivered=? WHERE event_id=?', (stamp(), int(delivered), event_id)).rowcount == 1, 'Unknown event')
