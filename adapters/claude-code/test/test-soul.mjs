// Soul (persona) tests for the Claude Code adapter, driven against
// fake-claude.mjs (no real CLI, no tokens).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAdapter } from '../src/core.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-soul-test-'));
const adapter = new ClaudeCodeAdapter({
  stateDir: path.join(dir, 'state'),
  cli: path.join(dir, 'fake-claude.mjs'),
  envExtra: { FAKE_LOG: path.join(dir, 'fake-log.jsonl') },
});
fs.copyFileSync(new URL('./fake-claude.mjs', import.meta.url).pathname, path.join(dir, 'fake-claude.mjs'));
fs.chmodSync(path.join(dir, 'fake-claude.mjs'), 0o755);

const events = [];
adapter.on('event', (ev) => events.push(ev));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(pred, label, timeoutMs = 15000) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) { if (pred()) return; await sleep(100); }
  throw new Error('TIMEOUT: ' + label);
}

let failures = 0;
const check = (name, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failures++; };
const SOUL = '穏やかで少し控えめな口調で話すこと。';
const POLICY = { mode: 'edit', approval: 'never', exec: 'allow' };

try {
  // 1) invalid soul is rejected synchronously
  let rejected = null;
  try {
    await adapter.request('session.create', {
      operationId: 'op-bad', protocolVersion: '1', sessionId: 's-bad', cwd: dir, role: 'edit',
      permissionPolicy: POLICY, soul: 123,
    });
  } catch (e) { rejected = e; }
  check('non-string soul rejected', !!rejected && String(rejected.detail ?? rejected.message ?? rejected).includes('soul'));

  // 2) session with a soul: stored, and present in the system prompt
  await adapter.request('session.create', {
    operationId: 'op-soul', protocolVersion: '1', sessionId: 's-soul', cwd: dir, role: 'edit',
    permissionPolicy: POLICY, soul: SOUL,
  });
  await waitFor(() => events.some((e) => e.type === 'session.started' && e.sessionId === 's-soul'), 's-soul started');
  check('soul stored on the session', adapter.state.sessions['s-soul'].soul === SOUL);
  const withSoul = adapter.buildArgs('s-soul', { resume: false, projectMemory: undefined });
  const sysArg = withSoul.args[withSoul.args.indexOf('--append-system-prompt') + 1] ?? '';
  check('persona block in system prompt', sysArg.includes('<persona>') && sysArg.includes(SOUL));

  // 3) session without a soul: no persona block anywhere
  await adapter.request('session.create', {
    operationId: 'op-plain', protocolVersion: '1', sessionId: 's-plain', cwd: dir, role: 'edit',
    permissionPolicy: POLICY,
  });
  await waitFor(() => events.some((e) => e.type === 'session.started' && e.sessionId === 's-plain'), 's-plain started');
  check('no soul stored when absent', adapter.state.sessions['s-plain'].soul === null);
  const plain = adapter.buildArgs('s-plain', { resume: false, projectMemory: undefined });
  const plainSys = plain.args[plain.args.indexOf('--append-system-prompt') + 1] ?? '';
  check('no persona block without soul', !plainSys.includes('<persona>') && !plain.firstMessagePrefix.includes('<persona>'));
} catch (e) {
  console.log('FAIL exception: ' + (e?.stack ?? e));
  failures++;
} finally {
  try { await adapter.request('session.stop', { operationId: 'op-stop1', protocolVersion: '1', sessionId: 's-soul' }); } catch { /* ignore */ }
  try { await adapter.request('session.stop', { operationId: 'op-stop2', protocolVersion: '1', sessionId: 's-plain' }); } catch { /* ignore */ }
}
console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURES`);
process.exit(failures === 0 ? 0 : 1);
