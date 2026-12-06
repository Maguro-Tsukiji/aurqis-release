// Wake-turn + stopped-monitoring tests for the Claude Code adapter,
// driven against fake-claude.mjs (no real CLI, no tokens).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ClaudeCodeAdapter } from '../src/core.mjs';

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-wake-test-'));
const fakeLog = path.join(dir, 'fake-log.jsonl');
const adapter = new ClaudeCodeAdapter({
  stateDir: path.join(dir, 'state'),
  cli: path.join(dir, 'fake-claude.mjs'),
  envExtra: { FAKE_LOG: fakeLog },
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
const completed = (frag) => events.filter((e) => e.type === 'message.completed' && (e.text || '').includes(frag));
const turnsDone = () => events.filter((e) => e.type === 'turn.completed');
const fakeUserTexts = () => (fs.existsSync(fakeLog) ? fs.readFileSync(fakeLog, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l).user) : []);
let op = 0;
const send = (text) => adapter.request('session.send', { operationId: 'op-' + (++op), protocolVersion: '1', sessionId: 's-test', text });

let failures = 0;
const check = (name, ok) => { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (!ok) failures++; };

try {
  await adapter.request('session.create', {
    operationId: 'op-create', protocolVersion: '1', sessionId: 's-test', cwd: dir, role: 'edit',
    permissionPolicy: { mode: 'edit', approval: 'never', exec: 'allow' },
  });
  await waitFor(() => events.some((e) => e.type === 'session.started'), 'session.started');

  // Scenario 1: task finishes while idle -> wake turn reports.
  await send('LAUNCH_OK please');
  await waitFor(() => turnsDone().length === 1, 'turn 1 completes');
  await waitFor(() => completed('WAKE_REPORT').length === 1, 'wake report arrives', 15000);
  await waitFor(() => turnsDone().length === 2, 'wake turn completes');
  check('S1 wake turn opened after idle completion', fakeUserTexts().some((t) => t.includes('[システム通知]') && t.includes('bg1')));
  check('S1 wake report posted', completed('WAKE_REPORT').length === 1);
  check('S1 activity notice emitted', events.some((e) => e.type === 'session.activity' && (e.summary || '').includes('起床ターン')));

  // Scenario 2: task stopped mid-turn -> warning + verification wake.
  await send('LAUNCH_STOP please');
  await waitFor(() => turnsDone().length === 3, 'turn 3 completes');
  check('S2 stopped warning in activity', events.some((e) => e.type === 'session.activity' && (e.summary || '').includes('停止されました')));
  await waitFor(() => completed('WAKE_REPORT').length === 2, 'verification wake report', 15000);
  await waitFor(() => turnsDone().length === 4, 'verification wake completes');
  check('S2 verification wake prompt mentions stopped task', fakeUserTexts().some((t) => t.includes('[システム通知]') && t.includes('bg2') && t.includes('stopped')));

  // Scenario 3: CLI self-starts after completion -> adoption, no wake prompt.
  const wakePromptsBefore = fakeUserTexts().filter((t) => t.includes('[システム通知]')).length;
  await send('LAUNCH_SPON please');
  await waitFor(() => turnsDone().length === 5, 'turn 5 completes');
  await waitFor(() => completed('SPON_REPORT').length === 1, 'spontaneous report adopted', 10000);
  await waitFor(() => turnsDone().length === 6, 'adopted turn completes');
  await sleep(4000); // longer than the wake debounce: no wake prompt may follow
  check('S3 spontaneous turn adopted', completed('SPON_REPORT').length === 1);
  check('S3 no extra wake prompt written', fakeUserTexts().filter((t) => t.includes('[システム通知]')).length === wakePromptsBefore);
} catch (e) {
  console.log('ERROR: ' + e.message);
  failures++;
} finally {
  console.log(failures === 0 ? 'ALL PASS' : `${failures} FAILURE(S)`);
  process.exit(failures === 0 ? 0 : 1);
}
