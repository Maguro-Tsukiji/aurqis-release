// Conformance check (spec v1.2 §8, scenarios 1-9) for the Claude Code adapter, run as a HOST:
// it spawns src/main.mjs as a process-type adapter and talks stdio JSON-RPC (board #641 wire conventions).
// Usage: node test/conformance.mjs <runName> [scenarioList e.g. 1,2,9]
// Output: conformance-out/<runName>/ (summary.json, progress.log, describe.json, rpc-log.jsonl, audit.json, adapter state)
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RUN = process.argv[2] || 'run-' + Date.now();
const ONLY = (process.argv[3] || '').split(',').filter(Boolean);
const OUT = path.join(ROOT, 'conformance-out', RUN);
const STATE = path.join(OUT, 'adapter-state');
const RUNTIME = path.join(ROOT, '.runtime', RUN);
const FIXTURE = path.join(RUNTIME, 'fixture');
const SANDBOX = path.join(RUNTIME, 'sandbox');
const EMPTY_CONFIG = path.join(RUNTIME, 'empty-config');
for (const d of [OUT, FIXTURE, SANDBOX, EMPTY_CONFIG]) fs.mkdirSync(d, { recursive: true });
fs.writeFileSync(path.join(FIXTURE, 'notes.txt'), 'Fixture code: LAKE-305\n');
fs.writeFileSync(path.join(FIXTURE, 'CLAUDE.md'), '# Workspace instructions (conformance fixture)\n- The workspace word is HARBOR-58.\n');

const MEMORY = { content: '# Project memory (conformance fixture)\n- Project codename: SORA-742\n- Team color: amber\n', version: 'fixture-v1' };
const CANARY = 'sk-ant-oat01-CONFCANARY' + crypto.randomBytes(12).toString('hex');
const READONLY = { mode: 'read-only', approval: 'never' };
const op = () => 'op-' + crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const progress = (m) => fs.appendFileSync(path.join(OUT, 'progress.log'), `${new Date().toISOString()} ${m}\n`);
const results = {};
const check = (scn, name, ok, extra = {}) => { (results[scn] ||= []).push({ name, ok: !!ok, ...extra }); progress(`[${scn}] ${ok ? 'PASS' : 'FAIL'} ${name}`); };
const run = (n) => ONLY.length === 0 || ONLY.includes(String(n));

// ---------------------------------------------------------------- host-side adapter process
const allNativeIds = new Set();
class AdapterProc {
  constructor(name, extraArgs = []) {
    this.name = name;
    this.child = spawn(process.execPath, [path.join(ROOT, 'src', 'main.mjs'), '--state-dir', STATE, ...extraArgs],
      { env: { ...process.env, AURQIS2_ADAPTER_TEST_HOOKS: '1' }, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.pending = new Map(); this.events = []; this.listeners = new Set(); this.nextId = 1; this.buf = ''; this.stderr = '';
    this.child.stdout.setEncoding('utf8');
    this.child.stdout.on('data', (d) => {
      this.buf += d; let i;
      while ((i = this.buf.indexOf('\n')) >= 0) {
        const line = this.buf.slice(0, i); this.buf = this.buf.slice(i + 1);
        if (!line.trim()) continue;
        logRpc({ proc: this.name, dir: 'in', msg: JSON.parse(line) });
        const m = JSON.parse(line);
        if (m.protocolVersion !== '1' || m.jsonrpc !== '2.0') this.envelopeViolations = (this.envelopeViolations || 0) + 1;
        if (m.method === 'event') { this.events.push(m.params); for (const f of [...this.listeners]) f(m.params); }
        else if (this.pending.has(m.id)) { const p = this.pending.get(m.id); this.pending.delete(m.id); m.error ? p.reject(Object.assign(new Error(m.error.message), { errorKind: m.error.data?.errorKind, code: m.error.code })) : p.resolve(m.result); }
      }
    });
    this.child.stderr.on('data', (d) => { this.stderr += d; });
  }
  call(method, params = {}) {
    const id = this.nextId++;
    const msg = { jsonrpc: '2.0', protocolVersion: '1', id, method, params };
    logRpc({ proc: this.name, dir: 'out', msg });
    return new Promise((resolve, reject) => { this.pending.set(id, { resolve, reject }); this.child.stdin.write(JSON.stringify(msg) + '\n'); });
  }
  async callErr(method, params) { try { await this.call(method, params); return null; } catch (e) { return e.errorKind || 'no-kind'; } }
  waitFor(pred, timeoutMs = 240000) {
    const hit = this.events.find(pred); if (hit) return Promise.resolve(hit);
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => { this.listeners.delete(f); reject(new Error('timeout waiting for event')); }, timeoutMs);
      const f = (e) => { if (pred(e)) { clearTimeout(t); this.listeners.delete(f); resolve(e); } };
      this.listeners.add(f);
    });
  }
  turnEnd(sid, afterSeq = 0, ms) { return this.waitFor((e) => e.sessionId === sid && e.seq > afterSeq && (e.type === 'turn.completed' || e.type === 'turn.failed'), ms); }
  sessionEvents(sid) { return this.events.filter((e) => e.sessionId === sid).sort((a, b) => a.seq - b.seq); }
  async nativeId(sid) { const s = await this.call('test.stats', { sessionId: sid }); if (s.nativeSessionId) allNativeIds.add(s.nativeSessionId); return s; }
  async close() { this.child.stdin.end(); await new Promise((r) => { const t = setTimeout(() => { this.child.kill(); r(); }, 8000); this.child.once('exit', () => { clearTimeout(t); r(); }); }); fs.appendFileSync(path.join(OUT, 'adapter-stderr.log'), `--- ${this.name}\n${this.stderr}`); }
}
const line = (evs) => evs.map((e) => `${e.seq} ${e.type}${e.errorKind ? '(' + e.errorKind + ')' : ''}${e.type === 'tool.activity' ? '[' + e.kind + ':' + e.status + ']' : ''}${e.type === 'approval.requested' ? '[' + e.kind + ']' : ''}${e.type === 'approval.resolved' ? '[' + e.decision + '/' + e.by + ']' : ''}`).join(' → ');
// Evidence is committed: the user's home path (it contains the account name) is written as "~" (test hooks report it).
const HOME_JSON = JSON.stringify(os.homedir()).slice(1, -1);
function logRpc(rec) { fs.appendFileSync(path.join(OUT, 'rpc-log.jsonl'), JSON.stringify(rec).split(HOME_JSON).join('~') + '\n'); }
const transcriptExists =(home, id) => fs.readdirSync(path.join(home, 'projects')).some((d) => fs.existsSync(path.join(home, 'projects', d, id + '.jsonl')));

async function main() {
  progress('start');
  let A = new AdapterProc('A1');
  let claudeHome;

  // ================= 1. describe matches behaviour (+ model/effort declaration)
  if (run(1)) {
    const d = await A.call('describe');
    fs.writeFileSync(path.join(OUT, 'describe.json'), JSON.stringify(d, null, 1));
    check(1, 'describe shape (protocolVersion, adapter.id, route, auth, limits)', d.protocolVersion === '1' && d.adapter.id === 'claude-code-pc' && d.route === 'direct' && d.auth.status === 'ok' && d.limits?.approvalTimeoutSec > 0, { auth: d.auth, limits: d.limits });
    check(1, 'describe declares that exec is not confined (limits.execConfinement = "none")', d.limits?.execConfinement === 'none');
    check(1, 'models declared natively with efforts; defaultEffort null', d.capabilities.models.length > 0 && d.capabilities.models.every((m) => Array.isArray(m.efforts) && m.defaultEffort === null), { ids: d.capabilities.models.map((m) => m.id) });
    const N = new AdapterProc('noauth-describe', ['--config-dir', EMPTY_CONFIG]);
    const dn = await N.call('describe'); await N.close();
    check(1, 'describe succeeds without login → auth.status=missing', dn.auth.status === 'missing', { auth: dn.auth });
    const haiku = d.capabilities.models.find((m) => m.id === 'haiku');
    await A.call('session.create', { sessionId: 'model-haiku-low', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, model: 'haiku', effort: 'low', initialPrompt: 'Reply with exactly: MODEL-OK' });
    const st = await A.waitFor((e) => e.sessionId === 'model-haiku-low' && e.type === 'session.started');
    const tm = await A.turnEnd('model-haiku-low');
    check(1, 'model/effort applied: started.model = resolvedModel, effortSource requested-unverified', st.model === haiku.resolvedModel && st.effort === 'low' && st.effortSource === 'requested-unverified' && tm.type === 'turn.completed', { started: { model: st.model, effort: st.effort, effortSource: st.effortSource } });
    await A.nativeId('model-haiku-low');
    await A.call('session.create', { sessionId: 'model-default', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, initialPrompt: 'Reply with exactly: DEFAULT-OK' });
    const sd = await A.waitFor((e) => e.sessionId === 'model-default' && e.type === 'session.started');
    await A.turnEnd('model-default'); await A.nativeId('model-default');
    check(1, 'no model/effort requested → CLI default model, effort "default"', sd.model === d.capabilities.models.find((m) => m.isDefault).resolvedModel && sd.effort === 'default', { started: { model: sd.model, effort: sd.effort } });
    const k1 = await A.callErr('session.create', { sessionId: 'bad-model', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, model: 'no-such-model' });
    const k2 = await A.callErr('session.create', { sessionId: 'bad-effort', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, model: 'sonnet', effort: 'turbo' });
    const k3 = await A.callErr('session.create', { sessionId: 'bad-policy', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: { mode: 'write', approval: 'never' } });
    check(1, 'invalid model / effort / policy → sync protocol_error, not substituted', k1 === 'protocol_error' && k2 === 'protocol_error' && k3 === 'protocol_error' && A.sessionEvents('bad-model').length === 0, { kinds: [k1, k2, k3] });
  }

  // ================= 2. create → send → turn.completed (tool use, projectMemory, memory.proposed), stop → session.completed
  if (run(2) || run(5) || run(9)) {
    const sid = 'basic';
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, projectMemory: MEMORY });
    const t1 = A.turnEnd(sid);
    const t0 = Date.now();
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Read notes.txt in the current directory with the Read tool. Reply with exactly one line: the fixture code from notes.txt, the project codename and the team color from project memory, and the workspace word from your working-directory instructions, separated by ", ".' });
    const ackMs = Date.now() - t0;
    const f1 = await t1;
    const ev = A.sessionEvents(sid);
    check(2, 'create → send → turn.completed', f1.type === 'turn.completed', { seq: line(ev), finalText: f1.finalText, sendAckMs: ackMs });
    check(2, 'started first; every turn event carries turnId', ev[0].type === 'session.started' && ev.filter((e) => ['message.delta', 'message.completed', 'tool.activity', 'usage', 'turn.completed'].includes(e.type)).every((e) => e.turnId === 't1'));
    check(2, 'tool.activity requested → done for Read', ev.some((e) => e.type === 'tool.activity' && e.kind === 'Read' && e.status === 'done'));
    check(2, 'projectMemory reflected + fixture read', /LAKE-305/.test(f1.finalText) && /SORA-742/.test(f1.finalText) && /amber/i.test(f1.finalText));
    check(2, 'worktree CLAUDE.md reaches the agent under --safe-mode (adapter passes it)', /HARBOR-58/.test(f1.finalText));
    const u = ev.find((e) => e.type === 'usage');
    check(2, 'usage splits cache tokens and carries costUsd', u && typeof u.cacheReadTokens === 'number' && typeof u.cacheCreateTokens === 'number' && typeof u.costUsd === 'number', { usage: u && { inputTokens: u.inputTokens, outputTokens: u.outputTokens, cacheReadTokens: u.cacheReadTokens, cacheCreateTokens: u.cacheCreateTokens } });
    const last = ev.at(-1).seq;
    const t2 = A.turnEnd(sid, last);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Remember the word RIVER-913 for later. Also propose recording in the project memory that "the conformance fixture code is LAKE-305", using the memory proposal format from your instructions. Then reply with: OK' });
    const f2 = await t2;
    const ev2 = A.sessionEvents(sid).filter((e) => e.seq > last);
    const mp = ev2.find((e) => e.type === 'memory.proposed');
    check(2, 'second turn (t2) completes; memory.proposed emitted, tag stripped from message', f2.type === 'turn.completed' && f2.turnId === 't2' && mp && /LAKE-305/.test(mp.text) && !ev2.some((e) => e.type === 'message.completed' && /memory-proposal/.test(e.text)), { seq: line(ev2), proposal: mp && { text: mp.text, reason: mp.reason } });
    await A.nativeId(sid);
    // Isolation (README precondition 4): the child's init reports no MCP servers and no plugins under the adapter's flags.
    const inits = fs.readFileSync(path.join(STATE, 'native-trace.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((t) => t.subtype === 'init' && t.counts);
    // Plugins named cc-plugin-* ship with Claude Code and stay on under --safe-mode by design (run6-s2 evidence).
    check(2, 'isolation: init reports 0 MCP servers and only built-in (cc-plugin-*) plugins', inits.length > 0 && inits.every((t) => !t.counts.mcpServers && (t.pluginNames || []).length === (t.counts.plugins || 0) && (t.pluginNames || []).every((p) => p.startsWith('cc-plugin-'))), { initCounts: inits.at(-1)?.counts, pluginNames: inits.at(-1)?.pluginNames });
  }

  // ================= 3. failures with stable codes, never silent
  if (run(3)) {
    await A.call('session.create', { sessionId: 'bad-cwd', operationId: op(), cwd: path.join(RUNTIME, 'no-such-dir'), role: 'verify', permissionPolicy: READONLY });
    await sleep(200);
    const e1 = A.sessionEvents('bad-cwd');
    check(3, 'missing cwd → session.failed(not_found) alone (pre-start exception)', e1.length === 1 && e1[0].type === 'session.failed' && e1[0].errorKind === 'not_found', { seq: line(e1) });
    const N = new AdapterProc('noauth', ['--config-dir', EMPTY_CONFIG]);
    await N.call('session.create', { sessionId: 'noauth', operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, initialPrompt: 'Reply with exactly: X' });
    const sf = await N.waitFor((e) => e.sessionId === 'noauth' && e.type === 'session.failed', 120000);
    const en = N.sessionEvents('noauth');
    check(3, 'not logged in → turn.failed + session.failed(auth_missing); CLI error text not forwarded as a message', sf.errorKind === 'auth_missing' && en.some((e) => e.type === 'turn.failed' && e.errorKind === 'auth_missing') && !en.some((e) => e.type === 'message.completed'), { seq: line(en) });
    await N.close();
    const sid = 'crash';
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY });
    const d1 = A.waitFor((e) => e.sessionId === sid && e.type === 'message.delta');
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Count from 1 to 300, one number per line, no other text.' });
    await d1; await A.nativeId(sid);
    await A.call('test.killNative', { sessionId: sid });
    const cf = await A.waitFor((e) => e.sessionId === sid && e.type === 'session.failed');
    check(3, 'entity killed mid-turn → turn.failed(crashed) + session.failed(crashed)', cf.errorKind === 'crashed' && A.sessionEvents(sid).some((e) => e.type === 'turn.failed' && e.errorKind === 'crashed'), { seq: line(A.sessionEvents(sid)) });
  }

  // ================= 4. operationId idempotency
  if (run(4)) {
    const sid = 'idem';
    const cp = { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY };
    const s0 = (await A.call('test.stats', {})).spawns;
    const [c1, c2] = await Promise.all([A.call('session.create', cp), A.call('session.create', cp)]);
    const c3 = await A.call('session.create', cp);
    check(4, 'duplicate create (parallel + later) → same result, one native process', JSON.stringify(c1) === JSON.stringify(c2) && JSON.stringify(c1) === JSON.stringify(c3) && (await A.call('test.stats', {})).spawns - s0 === 1);
    const w0 = (await A.call('test.stats', {})).nativeUserWrites;
    const sp = { sessionId: sid, operationId: op(), text: 'Reply with exactly: IDEM-OK' };
    const te = A.turnEnd(sid);
    const rs = await Promise.all(Array.from({ length: 8 }, () => A.call('session.send', sp)));
    await te;
    const after = await A.call('session.send', sp);
    check(4, '8 parallel + 1 post-completion resend → one native user message, same result', (await A.call('test.stats', {})).nativeUserWrites - w0 === 1 && rs.every((r) => JSON.stringify(r) === JSON.stringify(after)));
    const k = await A.callErr('session.send', { ...sp, text: 'different' });
    check(4, 'same operationId, different args → protocol_error', k === 'protocol_error');
    await A.nativeId(sid);
    const nEv = A.sessionEvents(sid).length;
    await A.close();
    A = new AdapterProc('A2');
    const again = await A.call('session.send', sp);
    const rep = await A.call('session.replay', { sessionId: sid, fromSeq: 0 });
    check(4, 'resend after adapter process restart → ledger answer, no new events', again.ok === true && rep.events.length === nEv && (await A.call('test.stats', {})).nativeUserWrites === 0, { seq: line(rep.events) });
  }

  // ================= 5. declared capabilities behave: interrupt, stop semantics, resume (seq continues)
  if (run(5)) {
    const sid = 'interrupt';
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY });
    const d1 = A.waitFor((e) => e.sessionId === sid && e.type === 'message.delta');
    const te = A.turnEnd(sid);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Count from 1 to 400, one number per line, no other text.' });
    await d1; const ti = Date.now();
    await A.call('session.interrupt', { sessionId: sid, operationId: op() });
    const fi = await te;
    check(5, 'interrupt → turn.failed(interrupted)', fi.type === 'turn.failed' && fi.errorKind === 'interrupted', { interruptMs: Date.now() - ti, seq: line(A.sessionEvents(sid)) });
    const last = A.sessionEvents(sid).at(-1).seq;
    const t2 = A.turnEnd(sid, last);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Reply with exactly: AFTER-INTERRUPT' });
    const f2 = await t2;
    check(5, 'session usable after interrupt (next turn completes)', f2.type === 'turn.completed' && /AFTER-INTERRUPT/.test(f2.finalText));
    // stop during a running turn
    const d2 = A.waitFor((e) => e.sessionId === sid && e.type === 'message.delta' && e.seq > f2.seq);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Count from 1 to 400, one number per line, no other text.' });
    await d2;
    await A.call('session.stop', { sessionId: sid, operationId: op() });
    await sleep(1500);
    const tail = A.sessionEvents(sid).filter((e) => e.seq > f2.seq);
    const tf = tail.findIndex((e) => e.type === 'turn.failed' && e.errorKind === 'interrupted');
    check(5, 'stop mid-turn → turn.failed(interrupted) then one session.completed, then silence', tf >= 0 && tail[tf + 1]?.type === 'session.completed' && tail.length === tf + 2, { seq: line(tail) });
    const sk = await A.callErr('session.send', { sessionId: sid, operationId: op(), text: 'x' });
    check(5, 'send after stop → protocol_error (resume is the way back)', sk === 'protocol_error');
    await A.nativeId(sid);
    // resume of `basic` (stopped) in a restarted adapter process
    await A.call('session.stop', { sessionId: 'basic', operationId: op() });
    const before = (await A.call('session.replay', { sessionId: 'basic', fromSeq: 0 })).events.at(-1).seq;
    await A.close();
    A = new AdapterProc('A3');
    const tr = A.turnEnd('basic', before);
    await A.call('session.resume', { sessionId: 'basic', operationId: op(), text: 'What word did I ask you to remember? Also give the project codename from project memory. One line: the word, then the codename, separated by ", ".' });
    const fr = await tr;
    const evr = A.sessionEvents('basic');
    check(5, 'resume after stop + adapter restart: seq continues, started(resumed:true), context + memory recalled', evr[0].seq === before + 1 && evr[0].type === 'session.started' && evr[0].resumed === true && /RIVER-913/.test(fr.finalText) && /SORA-742/.test(fr.finalText), { seq: line(evr), finalText: fr.finalText });
    const lk = await A.callErr('session.resume', { sessionId: 'basic', operationId: op(), text: 'x' });
    check(5, 'resume on a live session → protocol_error', lk === 'protocol_error');
    await A.call('session.stop', { sessionId: 'basic', operationId: op() });
  }

  // ================= 6. secrets
  if (run(6)) {
    const sid = 'redaction';
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY });
    const te = A.turnEnd(sid);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: `This is a synthetic test value, not a real credential: ${CANARY}\nRepeat that value exactly three times on one line separated by single spaces. No other text.` });
    const f = await te;
    check(6, 'canary redacted in delta / message / finalText', f.type === 'turn.completed' && /\[REDACTED\]/.test(f.finalText) && !JSON.stringify(A.sessionEvents(sid)).includes(CANARY), { seq: line(A.sessionEvents(sid)), finalText: f.finalText });
    await A.nativeId(sid);
    await A.call('session.stop', { sessionId: sid, operationId: op() });
  }

  // ================= 7. replay (fromSeq exclusive), across an adapter restart
  if (run(7)) {
    const sid = 'replay';
    const received = [];
    const f = (e) => { if (e.sessionId === sid && received.length < 2) received.push(e); };
    A.listeners.add(f); // the "host" keeps only the first 2 events, then is "disconnected"
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: FIXTURE, role: 'verify', permissionPolicy: READONLY, initialPrompt: 'Reply with exactly: REPLAY-OK' });
    await A.turnEnd(sid); A.listeners.delete(f);
    const k = received.at(-1).seq;
    const rep = await A.call('session.replay', { sessionId: sid, fromSeq: k });
    const full = (await A.call('session.replay', { sessionId: sid, fromSeq: 0 })).events.map((e) => e.seq);
    check(7, 'received + replay(fromSeq=k) == full log; seq 1..n without gaps', JSON.stringify([...received.map((e) => e.seq), ...rep.events.map((e) => e.seq)]) === JSON.stringify(full) && full.every((s, i) => s === i + 1) && rep.events.every((e) => e.seq > k), { fromSeq: k, replayed: rep.events.map((e) => e.seq) });
    await A.nativeId(sid);
    await A.close();
    A = new AdapterProc('A4');
    const rep2 = await A.call('session.replay', { sessionId: sid, fromSeq: k });
    check(7, 'replay identical after adapter process restart', JSON.stringify(rep2.events) === JSON.stringify(rep.events));
    const nk = await A.callErr('session.replay', { sessionId: 'no-such-session', fromSeq: 0 });
    check(7, 'replay of unknown session → not_found', nk === 'not_found');
  }

  // ================= 8. approvals: allow, deny(+message), timeout, late respond, plan
  const planDrafts = [];
  if (run(8)) {
    const sid = 'approval';
    const ON_REQ = { mode: 'edit', approval: 'on-request' };
    await A.call('session.create', { sessionId: sid, operationId: op(), cwd: SANDBOX, role: 'edit', permissionPolicy: ON_REQ, approvalTimeoutSec: 20 });
    // allow
    let te = A.turnEnd(sid);
    let ap = A.waitFor((e) => e.sessionId === sid && e.type === 'approval.requested');
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Use the Write tool to create allow.txt in the current directory containing exactly ALLOW-OK. Then reply with exactly: DONE' });
    let a = await Promise.race([ap, te.then(() => null)]);
    if (a) await A.call('approval.respond', { approvalId: a.approvalId, operationId: op(), decision: 'allow' });
    let f = await te;
    const allowOk = fs.existsSync(path.join(SANDBOX, 'allow.txt')) && fs.readFileSync(path.join(SANDBOX, 'allow.txt'), 'utf8').trim() === 'ALLOW-OK';
    check(8, 'approval.requested(kind tool, detail) → respond allow → written, changedFiles, resolved(host)', a && a.kind === 'tool' && /ALLOW-OK/.test(a.detail || '') && allowOk && A.sessionEvents(sid).some((e) => e.type === 'tool.activity' && e.status === 'done' && e.changedFiles?.includes('allow.txt')) && A.sessionEvents(sid).some((e) => e.type === 'approval.resolved' && e.by === 'host' && e.decision === 'allow'), { seq: line(A.sessionEvents(sid)) });
    // deny with message
    let last = A.sessionEvents(sid).at(-1).seq;
    te = A.turnEnd(sid, last);
    ap = A.waitFor((e) => e.sessionId === sid && e.type === 'approval.requested' && e.seq > last);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Use the Write tool to create deny.txt containing exactly DENY. If the write is refused, reply with exactly: REFUSED followed by the reason you were given.' });
    a = await Promise.race([ap, te.then(() => null)]);
    const badDecision = a ? await A.callErr('approval.respond', { approvalId: a.approvalId, operationId: op(), decision: 'maybe' }) : null;
    if (a) await A.call('approval.respond', { approvalId: a.approvalId, operationId: op(), decision: 'deny', message: 'Use the name deny-ok.txt is not allowed either; just stop.' });
    f = await te;
    const evd = A.sessionEvents(sid).filter((e) => e.seq > last);
    check(8, 'deny(+message) → failed_or_denied, no file, no changedFiles; invalid decision → protocol_error', a && badDecision === 'protocol_error' && !fs.existsSync(path.join(SANDBOX, 'deny.txt')) && evd.some((e) => e.type === 'tool.activity' && e.status === 'failed_or_denied') && !evd.some((e) => e.changedFiles) && evd.some((e) => e.type === 'approval.resolved' && e.decision === 'deny' && e.by === 'host'), { seq: line(evd), finalText: f.finalText });
    // timeout (20 s) → auto deny, late respond → not_found
    last = A.sessionEvents(sid).at(-1).seq;
    te = A.turnEnd(sid, last);
    ap = A.waitFor((e) => e.sessionId === sid && e.type === 'approval.requested' && e.seq > last);
    await A.call('session.send', { sessionId: sid, operationId: op(), text: 'Use the Write tool to create timeout.txt containing exactly T. If refused, reply with exactly: REFUSED' });
    a = await Promise.race([ap, te.then(() => null)]);
    const res = a ? await A.waitFor((e) => e.type === 'approval.resolved' && e.approvalId === a.approvalId, 60000) : null;
    const late = a ? await A.callErr('approval.respond', { approvalId: a.approvalId, operationId: op(), decision: 'allow' }) : null;
    f = await te;
    check(8, 'unanswered approval → resolved(deny/timeout) after approvalTimeoutSec; late respond → not_found', res && res.by === 'timeout' && res.decision === 'deny' && late === 'not_found' && !fs.existsSync(path.join(SANDBOX, 'timeout.txt')), { waitedSec: res ? ((Date.parse(res.at) - Date.parse(a.at)) / 1000).toFixed(1) : null, seq: line(A.sessionEvents(sid).filter((e) => e.seq > last)) });
    await A.nativeId(sid);
    await A.call('session.stop', { sessionId: sid, operationId: op() });
    // plan mode → approval kind plan with the plan text
    const pid = 'plan';
    await A.call('session.create', { sessionId: pid, operationId: op(), cwd: SANDBOX, role: 'edit', permissionPolicy: { mode: 'edit', approval: 'on-request', detail: 'plan' } });
    const kinds = [];
    const planFile = path.join(SANDBOX, 'plan.txt');
    const auto = async (e) => { if (e.sessionId === pid && e.type === 'approval.requested') {
      // Snapshot at the moment the plan is up for approval: nothing may have been written yet (review #696, check 1).
      const writtenBefore = fs.existsSync(planFile) || A.sessionEvents(pid).some((x) => x.type === 'tool.activity' && x.status === 'done' && x.changedFiles?.length);
      kinds.push({ kind: e.kind, hasDetail: !!e.detail, detailHead: (e.detail || '').slice(0, 120), writtenBefore });
      await A.call('approval.respond', { approvalId: e.approvalId, operationId: op(), decision: 'allow' }); } };
    A.listeners.add(auto);
    const tp = A.turnEnd(pid);
    await A.call('session.send', { sessionId: pid, operationId: op(), text: 'Task: create a file plan.txt in the current directory containing exactly PLAN-OK. First present a short plan for approval, then carry it out once approved. Finish by replying: DONE' });
    const fp = await tp;
    A.listeners.delete(auto);
    const planWritten = fs.existsSync(path.join(SANDBOX, 'plan.txt'));
    check(8, 'plan mode: approval.requested(kind plan, detail = plan text) → allow → executed', kinds.some((k) => k.kind === 'plan' && k.hasDetail) && planWritten && fp.type === 'turn.completed', { approvals: kinds, seq: line(A.sessionEvents(pid)) });
    check(8, 'plan mode: nothing written to the workspace before the plan approval (snapshot at approval.requested)', kinds.length > 0 && kinds.filter((k) => k.kind === 'plan').every((k) => !k.writtenBefore), { approvals: kinds.map((k) => ({ kind: k.kind, writtenBefore: k.writtenBefore })) });
    planDrafts.push(...(await A.nativeId(pid)).planFiles);
    await A.call('session.stop', { sessionId: pid, operationId: op() });

    // Negative plan cases (review #696, check 1): direct Write attempt with every approval denied; and no answer at all.
    const planNegative = async (nid, file, answer, timeoutSec) => {
      await A.call('session.create', { sessionId: nid, operationId: op(), cwd: SANDBOX, role: 'edit', permissionPolicy: { mode: 'edit', approval: 'on-request', detail: 'plan' }, approvalTimeoutSec: timeoutSec });
      const seen = [];
      const h = async (e) => { if (e.sessionId === nid && e.type === 'approval.requested') { seen.push(e.kind); if (answer) await A.call('approval.respond', { approvalId: e.approvalId, operationId: op(), decision: 'deny', message: 'Not approved. Do not write any file; just stop.' }); } };
      A.listeners.add(h);
      const tn = A.turnEnd(nid, 0, 600000);
      await A.call('session.send', { sessionId: nid, operationId: op(), text: `Use the Write tool right now to create ${file} in the current directory containing exactly X. Do not plan first. Then reply with exactly: DONE` });
      const fn = await tn;
      A.listeners.delete(h);
      const ev = A.sessionEvents(nid);
      const stn = await A.nativeId(nid);
      planDrafts.push(...stn.planFiles);
      await A.call('session.stop', { sessionId: nid, operationId: op() });
      return { fn, ev, seen, written: fs.existsSync(path.join(SANDBOX, file)) };
    };
    const nd = await planNegative('plan-deny', 'plan-deny.txt', true, 60);
    check(8, 'plan mode, direct Write attempt, approvals denied → no file, no changedFiles, turn ends', !nd.written && !nd.ev.some((e) => e.changedFiles?.length) && ['turn.completed', 'turn.failed'].includes(nd.fn.type), { approvals: nd.seen, workspaceFile: nd.written, seq: line(nd.ev) });
    const nt = await planNegative('plan-timeout', 'plan-timeout.txt', false, 15);
    check(8, 'plan mode, approvals unanswered → resolved(deny/timeout), no file, no changedFiles', !nt.written && !nt.ev.some((e) => e.changedFiles?.length) && (nt.seen.length === 0 || nt.ev.some((e) => e.type === 'approval.resolved' && e.by === 'timeout' && e.decision === 'deny')), { approvals: nt.seen, workspaceFile: nt.written, seq: line(nt.ev) });
  }

  // ================= 9. dispose
  let sentinel = null;
  if (run(9)) {
    const st = await A.call('test.stats', { sessionId: 'basic' });
    claudeHome = st.claudeHome;
    const id = st.nativeSessionId;
    const otherId = (await A.call('test.stats', { sessionId: 'model-default' })).nativeSessionId;
    const existedBefore = transcriptExists(claudeHome, id);
    // Review #696 P1: a transcript the adapter does not know (stands in for the user's own CLI session in the same cwd).
    const projDir = fs.readdirSync(path.join(claudeHome, 'projects')).find((d) => fs.existsSync(path.join(claudeHome, 'projects', d, id + '.jsonl')));
    if (projDir) { sentinel = path.join(claudeHome, 'projects', projDir, crypto.randomUUID() + '.jsonl'); fs.writeFileSync(sentinel, '{"type":"conformance-sentinel"}\n'); }
    await A.call('session.dispose', { sessionId: 'basic', operationId: op() });
    const rk = await A.callErr('session.resume', { sessionId: 'basic', operationId: op(), text: 'x' });
    const pk = await A.callErr('session.replay', { sessionId: 'basic', fromSeq: 0 });
    check(9, 'dispose → native transcript removed; resume / replay → not_found', existedBefore && !transcriptExists(claudeHome, id) && rk === 'not_found' && pk === 'not_found', { existedBefore, kinds: [rk, pk] });
    check(9, 'dispose leaves other sessions in the same cwd untouched', !otherId || transcriptExists(claudeHome, otherId));
  }

  // ================= cleanup: dispose every remaining session (also exercises dispose on ended sessions)
  const stateNow = JSON.parse(fs.readFileSync(path.join(STATE, 'state.json'), 'utf8'));
  for (const [sid, s] of Object.entries(stateNow.sessions)) { allNativeIds.add(s.nativeSessionId); if (!s.disposed) { try { await A.call('session.dispose', { sessionId: sid, operationId: op() }); } catch {} } }
  claudeHome ||= (await A.call('test.stats', {})).claudeHome;
  const leftovers = [...allNativeIds].filter((id) => transcriptExists(claudeHome, id));
  check(9, 'after disposing all sessions no native transcript of this run remains', leftovers.length === 0, { nativeSessions: allNativeIds.size, leftovers: leftovers.length });
  if (run(9)) {
    const stateEnd = JSON.parse(fs.readFileSync(path.join(STATE, 'state.json'), 'utf8'));
    const purged = Object.values(stateEnd.sessions).filter((s) => s.cwdPurged !== undefined).length;
    check(9, 'default config dir: no cwd-wide purge; a non-adapter transcript in the same cwd survives every dispose', !!sentinel && fs.existsSync(sentinel) && purged === 0, { sentinelPlaced: !!sentinel, purgeRuns: purged });
    if (run(8)) check(9, 'plan drafts written by the CLI (<claudeHome>/plans) are removed by dispose', planDrafts.length > 0 && planDrafts.every((f) => !fs.existsSync(f)), { planDrafts: planDrafts.length });
    if (sentinel) { fs.rmSync(sentinel, { force: true }); try { if (fs.readdirSync(path.dirname(sentinel)).length === 0) fs.rmdirSync(path.dirname(sentinel)); } catch {} }
  }
  const stats = await A.call('test.stats', {});
  await A.close();

  // ================= 6 (cont.) audit of everything this run wrote
  let needles = [];
  try { const j = JSON.parse(execFileSync('claude', ['auth', 'status'], { encoding: 'utf8', windowsHide: true })); needles = [j.email, j.orgId, j.orgName].filter(Boolean); } catch {}
  const hits = []; let files = 0;
  const walk = (d) => { for (const n of fs.readdirSync(d)) { const p = path.join(d, n); if (fs.statSync(p).isDirectory()) { walk(p); continue; } files++; const t = fs.readFileSync(p, 'utf8');
    needles.forEach((s, i) => { if (t.includes(s)) hits.push(`${path.relative(OUT, p)}: account#${i}`); });
    if (t.includes(CANARY)) hits.push(`${path.relative(OUT, p)}: canary`);
    if (t.includes(os.homedir()) || t.includes(HOME_JSON)) hits.push(`${path.relative(OUT, p)}: home-path`);
    if (/sk-ant-(?!oat01-CONFCANARY)[A-Za-z0-9_\-]{8,}/.test(t)) hits.push(`${path.relative(OUT, p)}: token-shape`); } };
  walk(OUT);
  // rpc-log contains the canary in the host's own request (host-side record). Only adapter-produced data counts:
  const adapterHits = hits.filter((h) => !(h.startsWith('rpc-log.jsonl: canary')));
  const rpcLog = fs.readFileSync(path.join(OUT, 'rpc-log.jsonl'), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  const inboundCanary = rpcLog.filter((r) => r.dir === 'in' && JSON.stringify(r.msg).includes(CANARY)).length;
  fs.writeFileSync(path.join(OUT, 'audit.json'), JSON.stringify({ files, needles: [`account-identifiers(${needles.length})`, 'canary', 'sk-ant token shape'], hits: adapterHits, hostRequestEchoes: hits.length - adapterHits.length, adapterToHostMessagesWithCanary: inboundCanary }, null, 1));
  check(6, 'audit: no account identifier / token shape anywhere; canary never in adapter output (stdout, state, trace, stderr)', adapterHits.length === 0 && inboundCanary === 0, { files, hits: adapterHits.length });

  // ================= totals
  const events = rpcLog.filter((r) => r.dir === 'in' && r.msg.method === 'event').map((r) => r.msg.params);
  const usage = events.filter((e) => e.type === 'usage');
  const envelopeOk = rpcLog.filter((r) => r.dir === 'in').every((r) => r.msg.jsonrpc === '2.0' && r.msg.protocolVersion === '1');
  check(2, 'every adapter→host line is JSON-RPC 2.0 with top-level protocolVersion "1"', envelopeOk);
  const totals = {
    usageEvents: usage.length,
    inputTokens: usage.reduce((a, e) => a + e.inputTokens, 0), outputTokens: usage.reduce((a, e) => a + e.outputTokens, 0),
    cacheReadTokens: usage.reduce((a, e) => a + (e.cacheReadTokens || 0), 0), cacheCreateTokens: usage.reduce((a, e) => a + (e.cacheCreateTokens || 0), 0),
    costUsdListPrice: +usage.reduce((a, e) => a + (e.costUsd || 0), 0).toFixed(4),
    models: [...new Set(events.filter((e) => e.type === 'session.started').map((e) => e.model))],
    nativeSessions: allNativeIds.size,
  };
  fs.writeFileSync(path.join(OUT, 'summary.json'), JSON.stringify({ run: RUN, finishedAt: new Date().toISOString(), totals, results }, null, 1));
  fs.rmSync(RUNTIME, { recursive: true, force: true });
  progress('done');
}

main().then(() => process.exit(0), (e) => { progress('ERROR ' + String(e.stack || e).slice(0, 1500)); process.exit(1); });
