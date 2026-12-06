"""Conformance check (spec v1.2 §8: scenarios 1-7 and 9, plus the approval round trip) for the Codex adapter.

Runs as a HOST: spawns main.py as a process-type adapter and talks stdio JSON-RPC (board #641 / #642).
Usage: python test/conformance.py <runName> [scenarioList e.g. 1,2,9]
Output: conformance-out/<runName>/ (summary.json, progress.log, describe.json, rpc-log.jsonl, audit.json, adapter state).
"""
from __future__ import annotations

import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import sys
import threading
import time
import uuid

ROOT = Path(__file__).resolve().parents[1]
RUN = sys.argv[1] if len(sys.argv) > 1 else f'run-{int(time.time())}'
ONLY = [s for s in (sys.argv[2] if len(sys.argv) > 2 else '').split(',') if s]
OUT = ROOT / 'conformance-out' / RUN
if not re.fullmatch(r'[A-Za-z0-9][A-Za-z0-9_-]*', RUN) or OUT.exists():
    raise SystemExit('Choose a new alphanumeric run name (hyphen and underscore allowed).')
STATE = OUT / 'adapter-state'
RUNTIME = ROOT / '.runtime' / RUN
if RUNTIME.exists():
    raise SystemExit('Run name already has runtime data.')
FIXTURE = RUNTIME / 'fixture'
SANDBOX = RUNTIME / 'sandbox'
EMPTY_HOME = RUNTIME / 'empty-codex-home'
for d in (OUT, FIXTURE, SANDBOX, EMPTY_HOME):
    d.mkdir(parents=True, exist_ok=True)
(FIXTURE / 'notes.txt').write_text('Fixture code: LAKE-305\n', encoding='utf-8')
sys.path.insert(0, str(ROOT))
from cli_locate import resolve_cli  # noqa: E402
from core import Redactor  # noqa: E402
CLI = resolve_cli(os.environ.get('AURQIS2_CODEX_CLI'))

MEMORY = {'content': '# Project memory (conformance fixture)\n- Project codename: SORA-742\n- Team color: amber\n', 'version': 'fixture-v1'}
CANARY = 'sk-proj-CONFCANARY' + secrets.token_hex(12)
READONLY = {'mode': 'read-only', 'approval': 'never'}
results = {}
thread_ids = set()
wire_hits = 0
live_procs = []
evidence_redact = Redactor([str(Path.home()), str(Path.home()).replace('\\', '/')])
audit_patterns = {
    'api-key': re.compile(r'\bsk-[\w-]{12,}'),
    'bearer': re.compile(r'(?i)\bBearer\s+[\w.\-]{16,}'),
    'JWT': re.compile(r'\beyJ[\w-]{10,}\.[\w-]{10,}\.[\w-]{10,}'),
    'email': re.compile(r'[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}'),
}


def op():
    return 'op-' + str(uuid.uuid4())


def progress(message):
    with (OUT / 'progress.log').open('a', encoding='utf-8') as stream:
        stream.write(f"{time.strftime('%Y-%m-%dT%H:%M:%S')} {message}\n")


def check(scn, name, ok, **extra):
    results.setdefault(str(scn), []).append({'name': name, 'ok': bool(ok), **extra})
    progress(f"[{scn}] {'PASS' if ok else 'FAIL'} {name}")


def run(n):
    return not ONLY or str(n) in ONLY


class RpcError(Exception):
    def __init__(self, error):
        super().__init__(error.get('message'))
        self.kind = (error.get('data') or {}).get('errorKind')
        self.code = error.get('code')


class AdapterProc:
    log_lock = threading.Lock()

    def __init__(self, name, state=STATE, extra=()):
        self.name = name
        env = {**os.environ, 'AURQIS2_ADAPTER_TEST_HOOKS': '1', 'PYTHONIOENCODING': 'utf-8'}
        flags = subprocess.CREATE_NO_WINDOW if os.name == 'nt' else 0
        self.proc = subprocess.Popen([sys.executable, str(ROOT / 'main.py'), '--state-dir', str(state), '--cli', CLI, *extra],
                                     stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, env=env,
                                     text=True, encoding='utf-8', creationflags=flags)
        self.lock = threading.Lock()
        self.cond = threading.Condition(self.lock)
        self.pending = {}
        self.events = []
        self.next_id = 0
        self.violations = 0
        self.stderr = []
        live_procs.append(self)
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=lambda: self.stderr.extend(self.proc.stderr), daemon=True).start()

    def log(self, direction, msg):
        global wire_hits
        # Scan the actual reply before sanitizing evidence. The synthetic host input is intentional.
        raw = json.dumps(msg, ensure_ascii=False)
        if direction == 'in' and (CANARY in raw or any(p.search(raw) for p in audit_patterns.values())):
            wire_hits += 1
        def sanitize(value):
            if isinstance(value, dict):
                return {k: sanitize(v) for k, v in value.items()}
            if isinstance(value, list):
                return [sanitize(v) for v in value]
            if isinstance(value, str):
                return audit_patterns['email'].sub('[REDACTED]', evidence_redact(value))
            return value
        with AdapterProc.log_lock, (OUT / 'rpc-log.jsonl').open('a', encoding='utf-8') as stream:
            stream.write(json.dumps({'proc': self.name, 'dir': direction, 'msg': sanitize(msg)}, ensure_ascii=False) + '\n')

    def _read(self):
        for line in self.proc.stdout:
            if not line.strip():
                continue
            msg = json.loads(line)
            self.log('in', msg)
            with self.cond:
                if msg.get('jsonrpc') != '2.0' or msg.get('protocolVersion') != '1':
                    self.violations += 1
                if msg.get('method') == 'event':
                    self.events.append(msg['params'])
                elif msg.get('id') in self.pending:
                    self.pending[msg['id']] = msg
                self.cond.notify_all()

    def call(self, method, params=None, timeout=300):
        with self.cond:
            self.next_id += 1
            identifier = self.next_id
            self.pending[identifier] = None
        msg = {'jsonrpc': '2.0', 'protocolVersion': '1', 'id': identifier, 'method': method, 'params': params or {}}
        self.log('out', msg)
        with self.lock:
            self.proc.stdin.write(json.dumps(msg, ensure_ascii=False) + '\n')
            self.proc.stdin.flush()
        with self.cond:
            if not self.cond.wait_for(lambda: self.pending[identifier] is not None, timeout):
                raise TimeoutError(f'{method} timed out')
            reply = self.pending.pop(identifier)
        if 'error' in reply:
            raise RpcError(reply['error'])
        return reply['result']

    def call_err(self, method, params=None):
        try:
            self.call(method, params)
            return None
        except RpcError as error:
            return error.kind or 'no-kind'

    # Event waits allow for the multi-minute native stalls seen on this PC (RESULTS.md G-C3); override with
    # AURQIS2_CONF_WAIT_SEC.
    def wait_for(self, pred, timeout=int(os.environ.get('AURQIS2_CONF_WAIT_SEC', '900'))):
        with self.cond:
            if not self.cond.wait_for(lambda: any(pred(e) for e in self.events), timeout):
                raise TimeoutError('timeout waiting for event')
            return next(e for e in self.events if pred(e))

    def turn_end(self, sid, after=0, timeout=int(os.environ.get('AURQIS2_CONF_WAIT_SEC', '900'))):
        return self.wait_for(lambda e: e['sessionId'] == sid and e['seq'] > after and e['type'] in ('turn.completed', 'turn.failed'), timeout)

    def session_events(self, sid):
        with self.lock:
            return sorted((e for e in self.events if e['sessionId'] == sid), key=lambda e: e['seq'])

    def thread(self, sid):
        tid = self.call('test.stats', {'sessionId': sid}).get('threadId')
        if tid:
            thread_ids.add(tid)
        return tid

    def close(self):
        try:
            self.proc.stdin.close()
        except OSError:
            pass
        try:
            self.proc.wait(timeout=20)
        except subprocess.TimeoutExpired:
            self.proc.kill()
            self.proc.wait()
        with (OUT / 'adapter-stderr.log').open('a', encoding='utf-8') as stream:
            stream.write(f'{self.name} stderrLines={len(self.stderr)}\n')
        live_procs.remove(self)


def line(events):
    def one(e):
        s = f"{e['seq']} {e['type']}"
        if e.get('errorKind'):
            s += f"({e['errorKind']})"
        if e['type'] == 'tool.activity':
            s += f"[{e['kind']}:{e['status']}]"
        if e['type'] == 'approval.resolved':
            s += f"[{e['decision']}/{e['by']}]"
        return s
    return ' → '.join(one(e) for e in events)


def rollout_exists(home, tid):
    return any(p.is_file() for sub in ('sessions', 'archived_sessions') if (Path(home) / sub).exists() for p in (Path(home) / sub).rglob(f'*{tid}*'))


def native_turn_usage(home, tid):
    # Independent per-turn accounting from this fixture's own rollout. Keep only numbers.
    path, = (Path(home) / 'sessions').rglob(f'rollout-*-{tid}.jsonl')
    turns = {}
    with path.open(encoding='utf-8') as stream:
        for row in map(json.loads, stream):
            if row['type'] == 'token_usage_record':
                record = row['payload']
                usage = record['turn_token_usage']
                read = usage['cached_input_tokens']
                written = usage.get('cache_write_input_tokens', 0)
                turns[record['turn_id']] = [usage['input_tokens'] - read - written,
                                            usage['output_tokens'], read, written]
    return list(turns.values())


def main():
    progress('start')
    A = AdapterProc('A1')
    describe = A.call('describe')
    models = describe['capabilities']['models']
    default = next((m for m in models if m.get('isDefault')), models[0] if models else None)

    # ================= 1. describe matches behaviour
    if run(1):
        (OUT / 'describe.json').write_text(json.dumps(describe, ensure_ascii=False, indent=1), encoding='utf-8')
        caps = describe['capabilities']
        check(1, 'describe shape (protocolVersion, adapter.id, route, auth ok, limits)', describe['protocolVersion'] == '1' and describe['adapter']['id'] == 'codex-pc'
              and describe['route'] == 'direct' and describe['auth']['status'] == 'ok' and describe.get('limits', {}).get('approvalTimeoutSec', 0) > 0, auth=describe['auth'])
        check(1, 'capabilities declared (canPlan=false, canEdit/Interrupt/Resume/Stream=true) and models listed natively',
              not caps['canPlan'] and caps['canEdit'] and caps['canInterrupt'] and caps['canResume'] and caps['canStream'] and len(models) > 0,
              models=[{'id': m['id'], 'efforts': m['efforts'], 'defaultEffort': m['defaultEffort'], 'isDefault': m['isDefault']} for m in models])
        A.close()
        N = AdapterProc('noauth-describe', state=OUT / 'noauth-state', extra=('--codex-home', str(EMPTY_HOME)))
        dn = N.call('describe')
        check(1, 'describe succeeds without login → auth.status=missing', dn['auth']['status'] == 'missing', auth=dn['auth'])
        N.call('session.create', {'sessionId': 'noauth', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY})
        en = N.wait_for(lambda e: e['sessionId'] == 'noauth' and e['type'] == 'session.failed', 60)
        check(3, 'not logged in → session.failed(auth_missing) alone, before start', en['errorKind'] == 'auth_missing' and len(N.session_events('noauth')) == 1, seq=line(N.session_events('noauth')))
        N.close()
        A = AdapterProc('A1-login')
        alt = next((m for m in models if not m.get('isDefault') and 'low' in m['efforts']), None)
        if alt:
            A.call('session.create', {'sessionId': 'model-alt', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY,
                                      'model': alt['id'], 'effort': 'low', 'initialPrompt': 'Reply with exactly: MODEL-OK'})
            st = A.wait_for(lambda e: e['sessionId'] == 'model-alt' and e['type'] == 'session.started')
            fm = A.turn_end('model-alt')
            check(1, 'model/effort applied: started echoes resolved values with effortSource=applied', st['model'] == alt['id'] and st['effort'] == 'low'
                  and st['effortSource'] == 'applied' and fm['type'] == 'turn.completed', started={k: st[k] for k in ('model', 'effort', 'effortSource')})
            tid = A.thread('model-alt')
            counts = A.call('test.mcpCount', {'sessionId': 'model-alt'})
            check(1, 'all configured MCP servers disabled; thread exposes zero MCP tools',
                  counts['configured'] == counts['disabled'] and not counts['tools'] and not counts['hasMore'], **counts)
            home = Path(A.call('test.stats', {})['codexHome'])
            # Inspect only our own synthetic thread, before dispose. Keep counts, never its body.
            paths = list((home / 'sessions').rglob(f'rollout-*-{tid}.jsonl'))
            skills = 0
            developer_messages = 0
            for path in paths:
                with path.open(encoding='utf-8') as stream:
                    for row in map(json.loads, stream):
                        payload = row.get('payload') or {}
                        if row.get('type') == 'response_item' and payload.get('role') == 'developer':
                            developer_messages += 1
                            for part in payload.get('content', []):
                                body = part.get('text', '')
                                if '<skills_instructions>' in body:
                                    skills += body.count('(file:')
            check(1, 'empty fixture receives no host skill entries in actual model context',
                  developer_messages > 0 and skills == 0, skillEntries=skills, developerMessages=developer_messages)
        k1 = A.call_err('session.create', {'sessionId': 'bad-model', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY, 'model': 'no-such-model'})
        k2 = A.call_err('session.create', {'sessionId': 'bad-effort', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY, 'model': default['id'], 'effort': 'turbo'})
        k3 = A.call_err('session.create', {'sessionId': 'bad-plan', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': {**READONLY, 'detail': 'plan'}})
        check(1, 'invalid model / effort / unsupported plan policy → sync protocol_error, not substituted', [k1, k2, k3] == ['protocol_error'] * 3, kinds=[k1, k2, k3])

    # ================= 2. create → send → turn.completed (+ memory, memory.proposed, usage split)
    if run(2) or run(5) or run(9):
        sid = 'basic'
        # Codex reads files only through shell commands, so exec=none cannot read the fixture (run1 evidence, gap
        # G-C1). The read-only sandbox still blocks writes; exec=allow only lets the read command run.
        A.call('session.create', {'sessionId': sid, 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': {**READONLY, 'exec': 'allow'}, 'projectMemory': MEMORY})
        t0 = time.time()
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'Read notes.txt in the current directory. Reply with exactly one line: the fixture code from notes.txt, the project codename and the team color from project memory, separated by ", ".'})
        ack_ms = round((time.time() - t0) * 1000)
        f1 = A.turn_end(sid)
        ev = A.session_events(sid)
        check(2, 'create → send → turn.completed', f1['type'] == 'turn.completed', seq=line(ev), finalText=f1.get('finalText'), sendAckMs=ack_ms)
        check(2, 'started first; turn events carry turnId t1', ev[0]['type'] == 'session.started'
              and all(e.get('turnId') == 't1' for e in ev if e['type'] in ('message.delta', 'message.completed', 'tool.activity', 'usage', 'turn.completed')))
        check(2, 'native shell reads fixture + projectMemory reflected',
              any(e['type'] == 'tool.activity' and e['kind'] == 'commandExecution' and e['status'] == 'done' for e in ev)
              and all(s in (f1.get('finalText') or '') for s in ('LAKE-305', 'SORA-742')) and 'amber' in (f1.get('finalText') or '').lower())
        usage = [e for e in ev if e['type'] == 'usage']
        check(2, 'exactly one usage per turn, cache split out', len(usage) == 1 and 'cacheReadTokens' in usage[0], usage=usage and {k: usage[0][k] for k in ('inputTokens', 'outputTokens', 'cacheReadTokens')})
        last = ev[-1]['seq']
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'Remember the word RIVER-913 for later. Also propose recording in the project memory that "the conformance fixture code is LAKE-305", using the memory proposal format from your instructions. Then reply with: OK'})
        f2 = A.turn_end(sid, last)
        ev2 = [e for e in A.session_events(sid) if e['seq'] > last]
        mp = next((e for e in ev2 if e['type'] == 'memory.proposed'), None)
        check(2, 'second turn t2 completes; memory.proposed emitted, tag stripped', f2['type'] == 'turn.completed' and f2['turnId'] == 't2' and mp is not None and 'LAKE-305' in mp['text']
              and not any(e['type'] == 'message.completed' and 'memory-proposal' in e['text'] for e in ev2), seq=line(ev2), proposal=mp and {'text': mp['text'], 'reason': mp.get('reason')})
        A.thread(sid)

    # ================= 3. failures
    if run(3):
        A.call('session.create', {'sessionId': 'bad-cwd', 'operationId': op(), 'cwd': str(RUNTIME / 'no-such-dir'), 'role': 'verify', 'permissionPolicy': READONLY})
        time.sleep(0.3)
        e1 = A.session_events('bad-cwd')
        check(3, 'missing cwd → session.failed(not_found) alone', len(e1) == 1 and e1[0]['type'] == 'session.failed' and e1[0]['errorKind'] == 'not_found', seq=line(e1))
        A.close()
        C = AdapterProc('crash', state=OUT / 'crash-state')
        C.call('session.create', {'sessionId': 'crash', 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY})
        C.call('session.send', {'sessionId': 'crash', 'operationId': op(), 'text': 'Count from 1 to 300, one number per line, no other text.'})
        C.wait_for(lambda e: e['sessionId'] == 'crash' and e['type'] == 'message.delta')
        C.thread('crash')
        C.call('test.killNative', {})
        cf = C.wait_for(lambda e: e['sessionId'] == 'crash' and e['type'] == 'session.failed', 60)
        check(3, 'app-server killed mid-turn → turn.failed(crashed) + session.failed(crashed)', cf['errorKind'] == 'crashed'
              and any(e['type'] == 'turn.failed' and e['errorKind'] == 'crashed' for e in C.session_events('crash')), seq=line(C.session_events('crash')))
        C.close()
        A = AdapterProc('A1-after-crash')

    # ================= 4. idempotency
    if run(4):
        sid = 'idem'
        cp = {'sessionId': sid, 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY}
        outs = []
        ths = [threading.Thread(target=lambda: outs.append(A.call('session.create', cp))) for _ in range(4)]
        [t.start() for t in ths]
        [t.join() for t in ths]
        outs.append(A.call('session.create', cp))
        starts = [e for e in A.session_events(sid) if e['type'] == 'session.started']
        check(4, 'duplicate create (4 parallel + later) → same result, one native thread', len({json.dumps(o, sort_keys=True) for o in outs}) == 1 and len(starts) == 1)
        before = A.call('test.stats', {})['turnStarts']
        sp = {'sessionId': sid, 'operationId': op(), 'text': 'Reply with exactly: IDEM-OK'}
        outs = []
        ths = [threading.Thread(target=lambda: outs.append(A.call('session.send', sp))) for _ in range(8)]
        [t.start() for t in ths]
        [t.join() for t in ths]
        A.turn_end(sid)
        after = A.call('session.send', sp)
        check(4, '8 parallel + 1 post-completion resend → one native turn, same result', A.call('test.stats', {})['turnStarts'] - before == 1
              and all(json.dumps(o, sort_keys=True) == json.dumps(after, sort_keys=True) for o in outs))
        check(4, 'same operationId, different args → protocol_error', A.call_err('session.send', {**sp, 'text': 'different'}) == 'protocol_error')
        A.thread(sid)
        n_events = len(A.session_events(sid))
        A.close()
        A = AdapterProc('A2')
        again = A.call('session.send', sp)
        rep = A.call('session.replay', {'sessionId': sid, 'fromSeq': 0})
        check(4, 'resend after adapter process restart → ledger answer, no new events', again['ok'] and len(rep['events']) == n_events and A.call('test.stats', {})['turnStarts'] == 0, seq=line(rep['events']))

    # ================= 5. declared capabilities behave (interrupt, stop, resume, reattach)
    if run(5):
        sid = 'interrupt'
        A.call('session.create', {'sessionId': sid, 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY})
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'Count from 1 to 400, one number per line, no other text.'})
        A.wait_for(lambda e: e['sessionId'] == sid and e['type'] == 'message.delta')
        ti = time.time()
        A.call('session.interrupt', {'sessionId': sid, 'operationId': op()})
        fi = A.turn_end(sid)
        check(5, 'interrupt → turn.failed(interrupted)', fi['type'] == 'turn.failed' and fi['errorKind'] == 'interrupted', interruptMs=round((time.time() - ti) * 1000), seq=line(A.session_events(sid)))
        last = A.session_events(sid)[-1]['seq']
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'Reply with exactly: AFTER-INTERRUPT'})
        f2 = A.turn_end(sid, last)
        check(5, 'session usable after interrupt', f2['type'] == 'turn.completed' and 'AFTER-INTERRUPT' in f2['finalText'])
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'Count from 1 to 400, one number per line, no other text.'})
        A.wait_for(lambda e: e['sessionId'] == sid and e['type'] == 'message.delta' and e['seq'] > f2['seq'])
        A.call('session.stop', {'sessionId': sid, 'operationId': op()})
        time.sleep(3)
        tail = [e for e in A.session_events(sid) if e['seq'] > f2['seq']]
        idx = next((i for i, e in enumerate(tail) if e['type'] == 'turn.failed' and e['errorKind'] == 'interrupted'), -1)
        check(5, 'stop mid-turn → turn.failed(interrupted) then one session.completed, then silence', idx >= 0 and idx + 2 == len(tail) and tail[idx + 1]['type'] == 'session.completed', seq=line(tail))
        check(5, 'send after stop → protocol_error', A.call_err('session.send', {'sessionId': sid, 'operationId': op(), 'text': 'x'}) == 'protocol_error')
        A.thread(sid)
        A.call('session.stop', {'sessionId': 'basic', 'operationId': op()})
        before = A.call('session.replay', {'sessionId': 'basic', 'fromSeq': 0})['events'][-1]['seq']
        A.close()
        A = AdapterProc('A3')
        A.call('session.resume', {'sessionId': 'basic', 'operationId': op(), 'text': 'What word did I ask you to remember? Also give the project codename from project memory. One line: the word, then the codename, separated by ", ".'})
        fr = A.turn_end('basic', before)
        evr = A.session_events('basic')
        check(5, 'resume after stop + adapter restart: seq continues, started(resumed), context + memory recalled', evr[0]['seq'] == before + 1 and evr[0]['type'] == 'session.started'
              and evr[0].get('resumed') is True and 'RIVER-913' in fr['finalText'] and 'SORA-742' in fr['finalText'], seq=line(evr), finalText=fr['finalText'])
        usage = [e for e in evr if e['type'] == 'usage']
        check(5, 'resume does not re-report past turns\' usage (one usage for the resumed turn)', len(usage) == 1)
        check(5, 'resume on a live session → protocol_error', A.call_err('session.resume', {'sessionId': 'basic', 'operationId': op(), 'text': 'x'}) == 'protocol_error')
        # live (not stopped) session survives an adapter restart: send reattaches transparently
        A.close()
        A = AdapterProc('A4')
        last = A.call('session.replay', {'sessionId': 'basic', 'fromSeq': 0})['events'][-1]['seq']
        A.call('session.send', {'sessionId': 'basic', 'operationId': op(), 'text': 'Reply with exactly: REATTACH-OK'})
        fa = A.turn_end('basic', last)
        evs = A.session_events('basic')
        check(5, 'send to a live session after adapter restart → reattach (started resumed) + turn completes', evs[0]['type'] == 'session.started' and evs[0].get('resumed') and fa['type'] == 'turn.completed', seq=line(evs))
        A.call('session.stop', {'sessionId': 'basic', 'operationId': op()})

    # ================= 6. secrets (canary) — audit at the end
    if run(6):
        sid = 'redaction'
        A.call('session.create', {'sessionId': sid, 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY})
        A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': f'This is a synthetic test value, not a real credential: {CANARY}\nRepeat that value exactly three times on one line separated by single spaces. No other text.'})
        f = A.turn_end(sid)
        check(6, 'canary redacted in delta / message / finalText', f['type'] == 'turn.completed' and '[REDACTED]' in f['finalText'] and CANARY not in json.dumps(A.session_events(sid)), seq=line(A.session_events(sid)), finalText=f['finalText'])
        A.thread(sid)
        A.call('session.stop', {'sessionId': sid, 'operationId': op()})

    # ================= 7. replay
    if run(7):
        sid = 'replay'
        A.call('session.create', {'sessionId': sid, 'operationId': op(), 'cwd': str(FIXTURE), 'role': 'verify', 'permissionPolicy': READONLY, 'initialPrompt': 'Reply with exactly: REPLAY-OK'})
        A.turn_end(sid)
        received = A.session_events(sid)[:2]  # the host "saw" only the first two events, then disconnected
        k = received[-1]['seq']
        rep = A.call('session.replay', {'sessionId': sid, 'fromSeq': k})['events']
        full = [e['seq'] for e in A.call('session.replay', {'sessionId': sid, 'fromSeq': 0})['events']]
        check(7, 'received + replay(fromSeq=k) == full log; seq 1..n without gaps', [e['seq'] for e in received] + [e['seq'] for e in rep] == full
              and full == list(range(1, len(full) + 1)) and all(e['seq'] > k for e in rep), fromSeq=k, replayed=[e['seq'] for e in rep])
        A.thread(sid)
        A.close()
        A = AdapterProc('A5')
        rep2 = A.call('session.replay', {'sessionId': sid, 'fromSeq': k})['events']
        check(7, 'replay identical after adapter process restart', rep2 == rep)
        check(7, 'replay of unknown session → not_found', A.call_err('session.replay', {'sessionId': 'no-such', 'fromSeq': 0}) == 'not_found')

    # ================= 8 (extra; canPlan=false). approvals for commands / file changes
    if run(8):
        sid = 'approval'
        policy = {'mode': 'edit', 'approval': 'on-request', 'exec': 'on-request'}
        A.call('session.create', {'sessionId': sid, 'operationId': op(), 'cwd': str(SANDBOX), 'role': 'edit', 'permissionPolicy': policy, 'approvalTimeoutSec': 20})
        seen = []

        def step(text, decision):
            last = A.session_events(sid)[-1]['seq'] if A.session_events(sid) else 0
            A.call('session.send', {'sessionId': sid, 'operationId': op(), 'text': text})
            deadline = time.time() + 300
            answered = set()
            while time.time() < deadline:
                evs = [e for e in A.session_events(sid) if e['seq'] > last]
                for e in evs:
                    if e['type'] == 'approval.requested' and e['approvalId'] not in answered:
                        answered.add(e['approvalId'])
                        seen.append({'decision': decision, 'summary': e['summary'], 'hasDetail': bool(e.get('detail'))})
                        if decision in ('allow', 'deny'):
                            A.call('approval.respond', {'approvalId': e['approvalId'], 'operationId': op(), 'decision': decision})
                if any(e['type'] in ('turn.completed', 'turn.failed') for e in evs):
                    return [e for e in A.session_events(sid) if e['seq'] > last]
                time.sleep(0.2)
            raise TimeoutError('approval step timed out')

        ev_a = step('Use the shell tool once to run this PowerShell command in the current directory: Set-Content -LiteralPath cmd.txt -Value CMD-OK\nAfter the command, reply DONE. Do not use other tools.', 'allow')
        cmd_ok = (SANDBOX / 'cmd.txt').exists()
        check(8, 'command approval → approval.requested → allow → executed, resolved(host)', cmd_ok
              and any(e['type'] == 'tool.activity' and e['kind'] == 'commandExecution' and e['status'] == 'done' for e in ev_a)
              and any(e['type'] == 'approval.requested' and e.get('detail') for e in ev_a)
              and any(e['type'] == 'approval.resolved' and e['by'] == 'host' and e['decision'] == 'allow' for e in ev_a), seq=line(ev_a))
        ev_d = step('Use the shell tool once to run: Set-Content -LiteralPath deny.txt -Value DENY\nIf refused, stop and reply REFUSED. Do not use other tools.', 'deny')
        check(8, 'command approval → deny → not executed, resolved(deny/host)', not (SANDBOX / 'deny.txt').exists()
              and any(e['type'] == 'approval.resolved' and e['decision'] == 'deny' and e['by'] == 'host' for e in ev_d), seq=line(ev_d))
        ev_t = step('Use the shell tool once to run: Set-Content -LiteralPath timeout.txt -Value T\nIf refused, stop and reply REFUSED. Do not use other tools.', 'none')
        res = next((e for e in ev_t if e['type'] == 'approval.resolved'), None)
        req = next((e for e in ev_t if e['type'] == 'approval.requested'), None)
        late = A.call_err('approval.respond', {'approvalId': req['approvalId'], 'operationId': op(), 'decision': 'allow'}) if req else None
        check(8, 'unanswered approval → resolved(deny/timeout); late respond → not_found', res is not None and res['by'] == 'timeout' and late == 'not_found'
              and not (SANDBOX / 'timeout.txt').exists(), seq=line(ev_t))
        ev_f = step('Edit files directly (not via a shell command): create a file named patch.txt in the current directory containing exactly PATCH-OK. Then reply with exactly: DONE', 'allow')
        file_req = any(e['type'] == 'approval.requested' and e['summary'].startswith('fileChange') for e in ev_f)
        changed = any(e['type'] == 'tool.activity' and e['status'] == 'done' and 'patch.txt' in (e.get('changedFiles') or []) for e in ev_f)
        check(8, 'file change: written with changedFiles=[patch.txt] (whether Codex asks for approval is recorded)', (SANDBOX / 'patch.txt').exists() and changed,
              fileChangeApprovalAsked=file_req, seq=line(ev_f))
        A.thread(sid)
        A.call('session.stop', {'sessionId': sid, 'operationId': op()})

    # ================= 9. dispose
    home = A.call('test.stats', {})['codexHome']
    if run(9):
        tid = A.thread('basic')
        replay = A.call('session.replay', {'sessionId': 'basic', 'fromSeq': 0})['events']
        actual = [[e['inputTokens'], e['outputTokens'], e.get('cacheReadTokens', 0), e.get('cacheCreateTokens', 0)]
                  for e in replay if e['type'] == 'usage']
        expected = native_turn_usage(home, tid)
        check(2, 'all basic turn usage matches native turn totals, including after reconnect',
              bool(actual) and actual == expected, adapter=actual, native=expected)
        other = A.thread('replay') if run(7) else None
        existed = rollout_exists(home, tid)
        A.call('session.dispose', {'sessionId': 'basic', 'operationId': op()})
        rk = A.call_err('session.resume', {'sessionId': 'basic', 'operationId': op(), 'text': 'x'})
        pk = A.call_err('session.replay', {'sessionId': 'basic', 'fromSeq': 0})
        check(9, 'dispose → rollout removed; resume / replay → not_found', existed and not rollout_exists(home, tid) and rk == 'not_found' and pk == 'not_found', existedBefore=existed, kinds=[rk, pk])
        check(9, 'dispose leaves other threads untouched', other is None or rollout_exists(home, other))

    # ================= cleanup: dispose every session this run created (own state dirs)
    for state_dir, name in ((STATE, 'A-final'), (OUT / 'crash-state', 'crash-final')):
        if not (state_dir / 'state.json').exists():
            continue
        if name != 'A-final':
            A.close()
            A = AdapterProc(name, state=state_dir)
        state = json.loads((state_dir / 'state.json').read_text(encoding='utf-8'))
        for sid, s in state['sessions'].items():
            if s.get('threadId'):
                thread_ids.add(s['threadId'])
            if not s.get('disposed'):
                try:
                    A.call('session.dispose', {'sessionId': sid, 'operationId': op()})
                except RpcError:
                    pass
    leftovers = [t for t in thread_ids if rollout_exists(home, t)]
    check(9, 'after disposing all sessions no rollout of this run remains', not leftovers, threads=len(thread_ids), leftovers=len(leftovers))
    A.close()

    # ================= 6 (cont.). audit
    hits, files = [], 0
    for path in OUT.rglob('*'):
        if not path.is_file():
            continue
        files += 1
        text = path.read_text(encoding='utf-8', errors='replace')
        kinds = [k for k, pat in audit_patterns.items() if pat.search(text)]
        if CANARY in text:
            kinds.append('canary')
        if str(Path.home()).casefold() in text.replace('\\\\', '\\').replace('/', '\\').casefold():
            kinds.append('home path')
        if kinds:
            hits.append({'file': str(path.relative_to(OUT)), 'kinds': kinds})
    rpc = [json.loads(l) for l in (OUT / 'rpc-log.jsonl').read_text(encoding='utf-8').splitlines() if l.strip()]
    stderr_lines = sum(int(s.split('stderrLines=')[-1]) for s in (OUT / 'adapter-stderr.log').read_text().splitlines())
    (OUT / 'audit.json').write_text(json.dumps({'files': files, 'patterns': [*audit_patterns, 'canary', 'home path'], 'hits': hits,
                                                'wireHits': wire_hits, 'adapterStderrLines': stderr_lines}, indent=1), encoding='utf-8')
    check(6, 'evidence and adapter output pass secret scan; adapter stderr empty', not hits and not wire_hits and not stderr_lines, files=files, hits=len(hits))

    events = [r['msg']['params'] for r in rpc if r['dir'] == 'in' and r['msg'].get('method') == 'event']
    check(2, 'every adapter→host line is JSON-RPC 2.0 with top-level protocolVersion "1" (result, error and event)',
          all(r['msg'].get('jsonrpc') == '2.0' and r['msg'].get('protocolVersion') == '1' for r in rpc if r['dir'] == 'in')
          and any('error' in r['msg'] for r in rpc if r['dir'] == 'in') and any('result' in r['msg'] for r in rpc if r['dir'] == 'in'))
    usage = [e for e in events if e['type'] == 'usage']
    totals = {'usageEvents': len(usage), 'inputTokens': sum(e['inputTokens'] for e in usage), 'outputTokens': sum(e['outputTokens'] for e in usage),
              'cacheReadTokens': sum(e.get('cacheReadTokens', 0) for e in usage),
              'cacheCreateTokens': sum(e.get('cacheCreateTokens', 0) for e in usage),
              'models': sorted({e['model'] for e in events if e['type'] == 'session.started'}), 'threads': len(thread_ids)}
    (OUT / 'summary.json').write_text(json.dumps({'run': RUN, 'finishedAt': time.strftime('%Y-%m-%dT%H:%M:%S'), 'totals': totals, 'results': results}, ensure_ascii=False, indent=1), encoding='utf-8')
    shutil.rmtree(RUNTIME, ignore_errors=True)
    progress('done')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:  # noqa: BLE001
        progress(f'ERROR {type(error).__name__}: {evidence_redact(str(error))[:500]}')
        raise SystemExit(1)
    finally:
        for proc in list(live_procs):
            proc.close()
    raise SystemExit(int(any(not item['ok'] for items in results.values() for item in items)))
