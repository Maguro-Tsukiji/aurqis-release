#!/usr/bin/env node
// Fake claude CLI for adapter tests: speaks just enough stream-json.
// Behavior is driven by trigger words in the user message text.
// Every user message received is appended to $FAKE_LOG (one JSON per line).
import fs from 'node:fs';
import readline from 'node:readline';

const log = (obj) => { if (process.env.FAKE_LOG) fs.appendFileSync(process.env.FAKE_LOG, JSON.stringify(obj) + '\n'); };
const emit = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');
const assistant = (text) => emit({ type: 'assistant', message: { role: 'assistant', model: 'fake-1', content: [{ type: 'text', text }] } });
const result = (text) => emit({ type: 'result', subtype: 'success', is_error: false, result: text, usage: { input_tokens: 1, output_tokens: 1 } });
const taskStarted = (id, desc) => emit({ type: 'system', subtype: 'task_started', task_id: id, description: desc, task_type: 'local_bash' });
const taskNotif = (id, status) => emit({ type: 'system', subtype: 'task_notification', task_id: id, status, summary: 'fake task ' + id });

emit({ type: 'system', subtype: 'init', model: 'fake-1', permissionMode: 'default', tools: ['Bash', 'Read'] });

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  let m; try { m = JSON.parse(line); } catch { return; }
  if (m.type !== 'user') return;
  const text = typeof m.message?.content === 'string' ? m.message.content : '';
  log({ user: text });
  if (text.includes('LAUNCH_OK')) {
    taskStarted('bg1', 'long test run');
    assistant('launched ok');
    result('launched ok');
    setTimeout(() => taskNotif('bg1', 'completed'), 400);
  } else if (text.includes('LAUNCH_STOP')) {
    taskStarted('bg2', 'doomed run');
    assistant('launching stop-case');
    taskNotif('bg2', 'stopped');
    result('all good');
  } else if (text.includes('LAUNCH_SPON')) {
    taskStarted('bg3', 'self report run');
    assistant('launched spon');
    result('launched spon');
    setTimeout(() => {
      taskNotif('bg3', 'completed');
      setTimeout(() => {
        emit({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: '<task-notification>bg3 completed</task-notification>' }] } });
        assistant('SPON_REPORT');
        result('SPON_REPORT');
      }, 150);
    }, 400);
  } else if (text.includes('[システム通知]')) {
    assistant('WAKE_REPORT');
    result('WAKE_REPORT');
  } else {
    assistant('ECHO');
    result('ECHO');
  }
});
