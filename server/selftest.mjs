// End-to-end smoke test for agy-opencode-bridge.
// Runs one sync delegation and one background delegation, then exits non-zero on failure.
//   node selftest.mjs
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import readline from 'node:readline';

const BRIDGE_SCRIPT = join(dirname(fileURLToPath(import.meta.url)), 'agy-opencode-bridge.mjs');

const srv = spawn(process.execPath, [BRIDGE_SCRIPT], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: process.cwd(),
});

const rl = readline.createInterface({ input: srv.stdout });
const pending = new Map();
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const w = pending.get(msg.id);
  if (w) { pending.delete(msg.id); w(msg); }
});

let seq = 0;
function rpc(method, params) {
  const id = ++seq;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error(`timeout: ${method}`)), 240_000);
  });
}

const call = async (name, args) => {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? '{}';
  return JSON.parse(text);
};

const problems = [];
const check = (ok, label, detail) => {
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${label}${detail ? '  ' + detail : ''}`);
  if (!ok) problems.push(label);
};

await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'selftest', version: '0' } });

const list = await rpc('tools/list', {});
const toolNames = list.result.tools.map((t) => t.name);
// Exact expected tool surface (board + panel + core job tools).
const EXPECTED_TOOL_NAMES = [
  'delegate_task', 'task_status', 'task_cancel', 'task_steer', 'clear_history',
  'list_models', 'set_model', 'check_update', 'list_jobs', 'bridge_info',
  'board_create', 'board_post', 'board_read', 'board_close',
  'open_panel', 'panel_snapshot', 'panel_post',
];
const missingTools = EXPECTED_TOOL_NAMES.filter((n) => !toolNames.includes(n));
const unexpectedTools = toolNames.filter((n) => !EXPECTED_TOOL_NAMES.includes(n));
const toolDiff = [
  missingTools.length ? `missing=${missingTools.join(',')}` : '',
  unexpectedTools.length ? `unexpected=${unexpectedTools.join(',')}` : '',
  `count=${toolNames.length}/${EXPECTED_TOOL_NAMES.length}`,
].filter(Boolean).join(' ');
check(
  missingTools.length === 0 && unexpectedTools.length === 0 && toolNames.length === EXPECTED_TOOL_NAMES.length,
  'tools/list',
  toolDiff,
);

const resList = await rpc('resources/list', {});
check(
  resList.result?.resources?.some((r) => r.uri === 'ui://opencode-worker/panel.html' && r.mimeType === 'text/html;profile=mcp-app'),
  'resources/list',
  resList.result?.resources?.map((r) => r.uri).join(','),
);

const resRead = await rpc('resources/read', { uri: 'ui://opencode-worker/panel.html' });
const panelHtml = resRead.result?.contents?.[0]?.text || '';
check(panelHtml.includes('OpenCode Warband'), 'resources/read (panel.html)', `${panelHtml.length} bytes`);

const panel = await call('open_panel', {});
check(panel.ok === true && Array.isArray(panel.jobs), 'open_panel', `jobs=${panel.jobs?.length}`);

const info = await call('bridge_info', {});
check(info.ok === true, 'bridge_info', info.opencode_cli);

const sync = await call('delegate_task', {
  prompt: 'Reply with exactly: BRIDGE_OK',
  mode: 'sync',
  timeout_seconds: 120,
  title: 'bridge-selftest-sync',
});
check(sync.state === 'done' && (sync.output || '').includes('BRIDGE_OK'), 'delegate_task sync', `${sync.model} | proxy=${sync.worker_proxy} | ${sync.output}`);

const bg = await call('delegate_task', {
  prompt: 'Reply with exactly: BG_OK',
  mode: 'background',
  title: 'bridge-selftest-bg',
});
check(bg.job_id != null && !!bg.done_file && !!bg.wait_cmd, 'delegate_task background', `${bg.job_id} | ${bg.done_file}`);

// Test zero-polling CLI `wait` mode (reactive wakeup path).
const waitResult = await new Promise((resolve) => {
  const w = spawn(process.execPath, [BRIDGE_SCRIPT, 'wait', bg.job_id, '--timeout', '120'], {
    stdio: ['ignore', 'pipe', 'pipe'],
    cwd: process.cwd(),
  });
  let out = '';
  let err = '';
  w.stdout.setEncoding('utf8');
  w.stdout.on('data', (c) => { out += c; });
  w.stderr.setEncoding('utf8');
  w.stderr.on('data', (c) => { err += c; });
  w.on('close', (code) => resolve({ code, out, err }));
});
let parsedWait = null;
try { parsedWait = JSON.parse(waitResult.out); } catch { /* ignore */ }
check(
  waitResult.code === 0 && parsedWait?.state === 'done' && (parsedWait?.output || '').includes('BG_OK'),
  'cli wait (.done.json reactive wakeup)',
  `exit=${waitResult.code} state=${parsedWait?.state} ${parsedWait?.output || waitResult.err}`,
);

const st = await call('task_status', { job_id: bg.job_id });
check(st.state === 'done' && (st.output || '').includes('BG_OK'), 'task_status', `${st.state} ${st.output || ''}`);

srv.kill();
console.log(problems.length ? `\n${problems.length} check(s) failed` : '\nall checks passed');
process.exit(problems.length ? 1 : 0);
