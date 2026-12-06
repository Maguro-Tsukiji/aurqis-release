// Unit tests for Claude Code adapter Task 2A (next-turn policy/model/effort updates)
// and Task 3 (turn idle no-event timeout watchdog + non-blocking session.stop / session.interrupt).
// Driven against a fake `claude` CLI in temp dir — no real CLI or tokens needed.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAdapter, TURN_IDLE_TIMEOUT_SEC } from '../src/core.mjs';

const FAKE_CLAUDE = `#!/usr/bin/env node
import fs from 'node:fs';
import readline from 'node:readline';

const logFile = process.env.FAKE_CLAUDE_LOG;
const log = (obj) => { if (logFile) fs.appendFileSync(logFile, JSON.stringify(obj) + '\\n'); };
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\\n');
log({ argv: process.argv.slice(2), pid: process.pid });

const MODELS = [
  { value: 'default', displayName: 'Default', resolvedModel: 'claude-opus-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
  { value: 'haiku', displayName: 'Haiku', resolvedModel: 'claude-haiku-5-5', supportsEffort: false, supportedEffortLevels: [] },
  { value: 'sonnet', displayName: 'Sonnet', resolvedModel: 'claude-sonnet-5', supportsEffort: true, supportedEffortLevels: ['low', 'medium', 'high'] },
];

const argVal = (flag) => { const i = process.argv.indexOf(flag); return i >= 0 ? process.argv[i + 1] : null; };
const initModel = argVal('--model') || 'claude-opus-5';
const isProbe = process.argv.includes('--no-session-persistence');

const pendingApprovals = new Map();
let reqSeq = 0;

if (!isProbe) {
  emit({ type: 'system', subtype: 'init', model: initModel, permissionMode: argVal('--permission-mode') || 'default', tools: (argVal('--tools') || '').split(',').filter(Boolean) });
}

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type === 'control_request') {
    const req = m.request || {};
    log({ control_request: req });
    if (req.subtype === 'initialize') {
      emit({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: { models: MODELS } } });
      return;
    }
    if (req.subtype === 'interrupt' && process.env.FAKE_HUNG_STOP === '1') {
      // Simulate hung child that ignores interrupt and stays open
      return;
    }
    emit({ type: 'control_response', response: { subtype: 'success', request_id: m.request_id, response: {} } });
    return;
  }
  if (m.type === 'control_response') {
    const r = m.response || {};
    const cb = pendingApprovals.get(r.request_id);
    if (cb) { pendingApprovals.delete(r.request_id); cb(r.response); }
    return;
  }
  if (m.type !== 'user') return;
  const text = typeof m.message?.content === 'string' ? m.message.content : '';
  log({ user: text, argv: process.argv.slice(2) });

  if (text.includes('ASK_WRITE')) {
    const id = 'ap-' + (++reqSeq);
    pendingApprovals.set(id, (resp) => {
      const behavior = resp?.behavior || 'deny';
      emit({ type: 'assistant', message: { role: 'assistant', model: initModel, content: [{ type: 'text', text: 'WRITE:' + behavior }] } });
      emit({ type: 'result', subtype: 'success', is_error: false, result: 'WRITE:' + behavior, usage: { input_tokens: 1, output_tokens: 1 } });
    });
    emit({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Write', input: { file_path: 'x.txt', content: 'hi' } } });
  } else if (text.includes('HANG_SILENT')) {
    // Emit nothing and never exit on stdin end when FAKE_HUNG_STOP=1
  } else if (text.includes('STREAM_LONG')) {
    let count = 0;
    const iv = setInterval(() => {
      count++;
      emit({ type: 'stream_event', event: { type: 'content_block_delta', delta: { type: 'text_delta', text: 'p' + count + ' ' } } });
      if (count >= 6) {
        clearInterval(iv);
        emit({ type: 'assistant', message: { role: 'assistant', model: initModel, content: [{ type: 'text', text: 'LONG_DONE' }] } });
        emit({ type: 'result', subtype: 'success', is_error: false, result: 'LONG_DONE', usage: { input_tokens: 1, output_tokens: 1 } });
      }
    }, 100);
  } else if (text.includes('APPROVAL_SLOW')) {
    const id = 'ap-' + (++reqSeq);
    pendingApprovals.set(id, (resp) => {
      setTimeout(() => {
        emit({ type: 'assistant', message: { role: 'assistant', model: initModel, content: [{ type: 'text', text: 'SLOW:' + resp?.behavior }] } });
        emit({ type: 'result', subtype: 'success', is_error: false, result: 'SLOW:' + resp?.behavior, usage: { input_tokens: 1, output_tokens: 1 } });
      }, 100);
    });
    emit({ type: 'control_request', request_id: id, request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'echo hi' } } });
  } else {
    emit({ type: 'assistant', message: { role: 'assistant', model: initModel, content: [{ type: 'text', text: 'ECHO:' + text }] } });
    emit({ type: 'result', subtype: 'success', is_error: false, result: 'ECHO:' + text, usage: { input_tokens: 1, output_tokens: 1 } });
  }
});

rl.on('close', () => {
  if (process.env.FAKE_HUNG_STOP === '1') {
    setInterval(() => {}, 10000);
  } else {
    process.exit(0);
  }
});
`;

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-sr-test-'));
const fakeCli = path.join(dir, 'fake-claude.mjs');
const fakeLog = path.join(dir, 'fake-claude.jsonl');
fs.writeFileSync(fakeCli, FAKE_CLAUDE);
fs.chmodSync(fakeCli, 0o755);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, label, timeoutMs = 8000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    const v = pred();
    if (v) return v;
    await sleep(20);
  }
  throw new Error('TIMEOUT: ' + label);
}
const readLog = () => fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : [];
let opSeq = 0;
const op = () => 'op-' + (++opSeq);

assert.equal(TURN_IDLE_TIMEOUT_SEC, 300);

// ---- 1. Next-turn permissionPolicy / model / effort overrides + validation ----
{
  const events = [];
  const adapter = new ClaudeCodeAdapter({ stateDir: path.join(dir, 's-override'), cli: fakeCli, envExtra: { FAKE_CLAUDE_LOG: fakeLog } });
  adapter.on('event', (ev) => events.push(ev));
  try {
    await adapter.request('session.create', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', cwd: dir, role: 'edit',
      permissionPolicy: { mode: 'edit', exec: 'none', approval: 'on-request' },
      model: 'default', effort: 'low',
    });
    await waitFor(() => events.some((e) => e.type === 'session.started' && e.sessionId === 's1'), 's1 started');

    // Invalid overrides reject synchronously without mutating stored settings
    await assert.rejects(() => adapter.request('session.send', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'bad', model: 'no-such-model',
    }), (err) => err.errorKind === 'protocol_error');
    await assert.rejects(() => adapter.request('session.send', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'bad', model: 'haiku', effort: 'medium',
    }), (err) => err.errorKind === 'protocol_error');
    assert.equal(adapter.state.sessions.s1.requested.model, 'default');
    assert.equal(adapter.state.sessions.s1.requested.effort, 'low');

    // Live control_request update when only model & approval mode change (no child respawn)
    const spawnsBefore = adapter.stats.spawns;
    await adapter.request('session.send', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'ASK_WRITE',
      permissionPolicy: { mode: 'edit', exec: 'none', approval: 'never' },
      model: 'sonnet', effort: null,
    });
    const t1 = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't1'), 't1 done');
    assert.equal(adapter.stats.spawns, spawnsBefore);
    assert.equal(t1.finalText, 'WRITE:allow'); // approval=never evaluated dynamically!
    const logs1 = readLog();
    assert.ok(logs1.some((l) => l.control_request?.subtype === 'set_permission_mode' && l.control_request.mode === 'acceptEdits'));
    assert.ok(logs1.some((l) => l.control_request?.subtype === 'set_model' && l.control_request.model === 'sonnet'));

    // Spawn-level update (exec: allow + effort: high) recycles child --resume with new flags (no extra session.started)
    const startedCountBefore = events.filter((e) => e.type === 'session.started').length;
    await adapter.request('session.send', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'HELLO_2',
      permissionPolicy: { mode: 'edit', exec: 'allow', approval: 'on-request' },
      model: 'default', effort: 'medium',
    });
    const t2 = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't2'), 't2 done');
    assert.equal(t2.finalText, 'ECHO:HELLO_2');
    assert.equal(events.filter((e) => e.type === 'session.started').length, startedCountBefore);
    const logs2 = readLog();
    const lastUser = logs2.filter((l) => l.user && l.user.includes('HELLO_2')).at(-1);
    assert.ok(lastUser.argv.includes('--resume'));
    assert.ok(lastUser.argv.includes('--allowedTools'));
    assert.equal(lastUser.argv[lastUser.argv.indexOf('--model') + 1], 'default');
    assert.equal(lastUser.argv[lastUser.argv.indexOf('--effort') + 1], 'medium');

    // Cross-boundary switch to haiku (no effort support) with omitted/null effort resets effort to null cleanly
    await adapter.request('session.send', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'TO_HAIKU',
      model: 'haiku', effort: null,
    });
    const tHaiku = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't3'), 't3 haiku done');
    assert.equal(tHaiku.finalText, 'ECHO:TO_HAIKU');
    assert.equal(adapter.state.sessions.s1.requested.model, 'haiku');
    assert.equal(adapter.state.sessions.s1.requested.effort, null);
    const haikuUser = readLog().filter((l) => l.user && l.user.includes('TO_HAIKU')).at(-1);
    assert.equal(haikuUser.argv[haikuUser.argv.indexOf('--model') + 1], 'haiku');
    assert.equal(haikuUser.argv.includes('--effort'), false);

    // Stop then resume with updated policy/model/effort
    await adapter.request('session.stop', { protocolVersion: '1', operationId: op(), sessionId: 's1' });
    await adapter.request('session.resume', {
      protocolVersion: '1', operationId: op(), sessionId: 's1', text: 'AFTER_RES',
      permissionPolicy: { mode: 'read-only', exec: 'none', approval: 'never' },
      model: 'sonnet', effort: 'medium',
    });
    const t3 = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't4'), 't4 done');
    assert.equal(t3.finalText, 'ECHO:AFTER_RES');
    const lastResUser = readLog().filter((l) => l.user && l.user.includes('AFTER_RES')).at(-1);
    assert.equal(lastResUser.argv[lastResUser.argv.indexOf('--permission-mode') + 1], 'dontAsk');
    assert.equal(lastResUser.argv[lastResUser.argv.indexOf('--model') + 1], 'sonnet');
    assert.equal(lastResUser.argv[lastResUser.argv.indexOf('--effort') + 1], 'medium');
    console.log('PASS claude-code Task 2A overrides & validation');
  } finally {
    await adapter.shutdown();
  }
}

// ---- 2. Turn idle watchdog (silence, flowing events, approval wait) ----
{
  const events = [];
  const adapter = new ClaudeCodeAdapter({
    stateDir: path.join(dir, 's-wd'), cli: fakeCli,
    turnIdleTimeoutSec: 0.35,
  });
  adapter.on('event', (ev) => events.push(ev));
  try {
    await adapter.request('session.create', {
      protocolVersion: '1', operationId: op(), sessionId: 'swd', cwd: dir, role: 'edit',
      permissionPolicy: { mode: 'edit', exec: 'on-request', approval: 'on-request' },
    });
    await waitFor(() => events.some((e) => e.type === 'session.started' && e.sessionId === 'swd'), 'swd started');

    // Silence -> turn.failed(timeout)
    await adapter.request('session.send', { protocolVersion: '1', operationId: op(), sessionId: 'swd', text: 'HANG_SILENT' });
    const tf = await waitFor(() => events.find((e) => e.type === 'turn.failed' && e.turnId === 't1'), 't1 timeout');
    assert.equal(tf.errorKind, 'timeout');
    assert.equal(adapter.live.get('swd')?.turn ?? null, null);

    // Next turn works cleanly and flowing events keep turn alive past 0.35s
    await adapter.request('session.send', { protocolVersion: '1', operationId: op(), sessionId: 'swd', text: 'STREAM_LONG' });
    const t2 = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't2'), 't2 long done');
    assert.equal(t2.finalText, 'LONG_DONE');

    // Approval wait > 0.35s does NOT time out
    await adapter.request('session.send', { protocolVersion: '1', operationId: op(), sessionId: 'swd', text: 'APPROVAL_SLOW' });
    const ap = await waitFor(() => events.find((e) => e.type === 'approval.requested' && e.turnId === 't3'), 'ap req');
    await sleep(600);
    assert.equal(events.some((e) => e.type === 'turn.failed' && e.turnId === 't3'), false);
    await adapter.request('approval.respond', { protocolVersion: '1', operationId: op(), approvalId: ap.approvalId, decision: 'allow' });
    const t3 = await waitFor(() => events.find((e) => e.type === 'turn.completed' && e.turnId === 't3'), 't3 approval done');
    assert.equal(t3.finalText, 'SLOW:allow');
    console.log('PASS claude-code Task 3.2 turn idle watchdog');
  } finally {
    await adapter.shutdown();
  }
}

// ---- 3. Non-blocking session.stop & session.interrupt on hung child ----
{
  const events = [];
  const adapter = new ClaudeCodeAdapter({
    stateDir: path.join(dir, 's-hung'), cli: fakeCli,
    envExtra: { FAKE_HUNG_STOP: '1', FAKE_CLAUDE_LOG: fakeLog },
  });
  adapter.on('event', (ev) => events.push(ev));
  try {
    await adapter.request('session.create', {
      protocolVersion: '1', operationId: op(), sessionId: 'shung', cwd: dir, role: 'edit',
      permissionPolicy: { mode: 'edit', exec: 'none', approval: 'on-request' },
    });
    await waitFor(() => events.some((e) => e.type === 'session.started' && e.sessionId === 'shung'), 'shung started');
    await adapter.request('session.send', { protocolVersion: '1', operationId: op(), sessionId: 'shung', text: 'HANG_SILENT' });

    const tInt0 = Date.now();
    await adapter.request('session.interrupt', { protocolVersion: '1', operationId: op(), sessionId: 'shung' });
    assert.ok(Date.now() - tInt0 < 500, 'session.interrupt must not block');

    const tStop0 = Date.now();
    await adapter.request('session.stop', { protocolVersion: '1', operationId: op(), sessionId: 'shung' });
    const stopMs = Date.now() - tStop0;
    assert.ok(stopMs < 500, `session.stop blocked for ${stopMs}ms`);

    const sEvs = events.filter((e) => e.sessionId === 'shung').map((e) => e.type);
    const idxFail = sEvs.indexOf('turn.failed');
    assert.ok(idxFail >= 0);
    assert.equal(events.filter((e) => e.sessionId === 'shung')[idxFail].errorKind, 'interrupted');
    assert.deepEqual(sEvs.slice(idxFail + 1), ['session.completed']);
    console.log('PASS claude-code Task 3.3 non-blocking stop/interrupt');
  } finally {
    await adapter.shutdown();
  }
}

console.log('ALL PASS');
