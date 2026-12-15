// Deterministic end-to-end tests for Warband Shared Board, @mention handoff,
// busy queueing, max_hops guard, silent-threshold monitor, CLI board/wait, and panel binding.
// Uses a lightweight mock OpenCode CLI so it runs in seconds with zero API calls.
//   node server/test-board.mjs

import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir } from 'node:os';
import readline from 'node:readline';

import {
  parseMentions, parseRefs, hasDoneTag,
  createBoard, appendBoardMessage, readBoardMessages, loadBoardMeta,
} from './board-store.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const BRIDGE_SCRIPT = join(HERE, 'agy-opencode-bridge.mjs');
const TMP_ROOT = mkdtempSync(join(tmpdir(), 'warband-test-'));
const LOG_DIR = join(TMP_ROOT, 'logs');
// Isolated store used for cross-process/locking/pagination tests.
const UNIT_LOG_DIR = join(TMP_ROOT, 'logs-unit');

// 1. Unit tests for parsing helpers
assert.deepEqual(parseMentions('Hey @Backend and @verifier, ignore foo@bar.com and @backend!'), ['backend', 'verifier']);
assert.deepEqual(parseRefs('Check #12 and (#3) but not foo#99'), [12, 3]);
assert.equal(hasDoneTag('All checks pass [done]'), true);
assert.equal(hasDoneTag('Still working'), false);
console.log('PASS  board-store parsing helpers');

// 2. C1: 20 concurrent `board post` processes must produce unique, contiguous seqs
const RACE_BOARD = 'c1-race';
createBoard(UNIT_LOG_DIR, { boardId: RACE_BOARD, title: 'C1 concurrency', cwd: process.cwd(), monitorEnabled: false });
const POST_COUNT = 20;
const postRuns = Array.from({ length: POST_COUNT }, (_, i) => new Promise((resolve, reject) => {
  const child = spawn(process.execPath, [
    BRIDGE_SCRIPT, 'board', 'post', '--board', RACE_BOARD, '--from', 'racer', '--kind', 'message',
    `concurrent post ${i}`,
  ], {
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, AGY_BRIDGE_LOG_DIR: UNIT_LOG_DIR },
  });
  let out = '';
  child.stdout.on('data', (c) => { out += c; });
  child.on('error', reject);
  child.on('close', (code) => (code === 0 ? resolve(out) : reject(new Error(`board post exited ${code}`))));
}));
await Promise.all(postRuns);
const raced = readBoardMessages(UNIT_LOG_DIR, RACE_BOARD);
assert.equal(raced.length, POST_COUNT, `expected ${POST_COUNT} messages, got ${raced.length}`);
const racedSeqs = raced.map((m) => m.seq);
assert.equal(new Set(racedSeqs).size, POST_COUNT, `duplicate seq after concurrent posts: ${racedSeqs.join(',')}`);
assert.deepEqual(racedSeqs, Array.from({ length: POST_COUNT }, (_, i) => i + 1), 'seqs should be contiguous');
assert.equal(
  existsSync(join(UNIT_LOG_DIR, 'boards', RACE_BOARD, '.board.lock')),
  false,
  'lockfile must be released after posting',
);
console.log('PASS  C1 concurrent board post -> unique seq (lockfile)');

// 3. M1: sinceSeq + limit returns the earliest N after the cursor (forward paging)
const page1 = readBoardMessages(UNIT_LOG_DIR, RACE_BOARD, { sinceSeq: 5, limit: 3 });
assert.deepEqual(page1.map((m) => m.seq), [6, 7, 8], 'sinceSeq+limit must page forward');
const page2 = readBoardMessages(UNIT_LOG_DIR, RACE_BOARD, { sinceSeq: 8, limit: 3 });
assert.deepEqual(page2.map((m) => m.seq), [9, 10, 11], 'second forward page');
const tail3 = readBoardMessages(UNIT_LOG_DIR, RACE_BOARD, { limit: 3 });
assert.deepEqual(tail3.map((m) => m.seq), [18, 19, 20], 'limit without sinceSeq still tails');
console.log('PASS  M1 sinceSeq+limit forward pagination');

// Create a mock OpenCode CLI script (Node + .cmd wrapper on Windows)
const MOCK_JS = join(TMP_ROOT, 'mock-opencode.mjs');
writeFileSync(MOCK_JS, `
import { execFileSync } from 'node:child_process';

const args = process.argv.slice(2);
const prompt = args[args.length - 1] || '';
const sessIdx = args.indexOf('--session');
const incomingSession = sessIdx >= 0 ? args[sessIdx + 1] : null;
const worker = process.env.AGY_WORKER_NAME || 'standalone';
const boardId = process.env.AGY_BOARD_ID || '';
const bridge = process.env.AGY_BRIDGE_SCRIPT || '';
const sessionId = incomingSession || ('sess_' + worker + '_' + Math.random().toString(36).slice(2, 6));

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + String.fromCharCode(10));
}

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  emit({ type: 'step_start', sessionID: sessionId });

  if (worker === 'builder' && prompt.includes('SCENARIO_HANDOFF_BUILDER')) {
    // Post via CLI board post mentioning @verifier, then mark [done]
    execFileSync(process.execPath, [bridge, 'board', 'post', 'Implemented API endpoint. @verifier please verify #2 [done]'], {
      env: process.env,
      stdio: 'ignore',
    });
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Posted to board via CLI.' } });
  } else if (worker === 'verifier' && prompt.includes('please verify #2')) {
    // Woken up by @builder via @mention! Verify sessionId was reused and reply with @coordinator + [done]
    const reused = incomingSession ? 'SESSION_REUSED' : 'NO_SESSION';
    emit({ type: 'text', sessionID: sessionId, part: { text: '@coordinator Verified #2 (' + reused + '). All tests pass [done]' } });
  } else if (worker === 'verifier' && prompt.includes('SCENARIO_HANDOFF_VERIFIER_INIT')) {
    // Stay waiting on initial turn (no [done])
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Verifier ready and standing by.' } });
  } else if (worker === 'slowpoke' && prompt.includes('QUEUED_PING')) {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Handled QUEUED_PING [done]' } });
  } else if (worker === 'slowpoke' && prompt.includes('SCENARIO_SLOW_WORKER')) {
    await sleep(900);
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Initial slow work complete.' } });
  } else if (worker === 'loopa') {
    emit({ type: 'text', sessionID: sessionId, part: { text: '@loopb PING_B' } });
  } else if (worker === 'loopb' && prompt.includes('PING_B')) {
    emit({ type: 'text', sessionID: sessionId, part: { text: '@loopa PING_A' } });
  } else if (worker === 'loopb') {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'LoopB ready.' } });
  } else if (worker === 'stalled' && prompt.includes('SCENARIO_STALL_WORKER')) {
    // Finishes turn without [done], going into waiting -> board goes silent
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Paused midway without handing off.' } });
  } else if (worker === 'recoverer' && prompt.includes('RECOVERY_PING')) {
    emit({ type: 'text', sessionID: sessionId, part: { text: '@coordinator recovered RECOVERY_PING [done]' } });
  } else if (worker === 'recoverer') {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'Recovery worker standing by.' } });
  } else if (worker === 'monitor' && prompt.includes('MONITOR_NOOP')) {
    // Healthy-board monitor: explicitly declines to act.
    emit({ type: 'text', sessionID: sessionId, part: { text: '[no-action]' } });
  } else if (worker === 'monitor') {
    emit({ type: 'text', sessionID: sessionId, part: { text: '@coordinator Detected stalled worker @stalled; please intervene.' } });
  } else {
    emit({ type: 'text', sessionID: sessionId, part: { text: 'STANDALONE_OK' } });
  }

  emit({ type: 'step_finish', sessionID: sessionId, part: { reason: 'end_turn', cost: 0.001, tokens: { input: 10, output: 10, reasoning: 0 } } });
}

main().catch((e) => { console.error(e); process.exit(1); });
`, 'utf8');

const MOCK_CLI = MOCK_JS;

// Launch MCP bridge against mock CLI
const srv = spawn(process.execPath, [BRIDGE_SCRIPT], {
  stdio: ['pipe', 'pipe', 'inherit'],
  cwd: process.cwd(),
  env: {
    ...process.env,
    AGY_BRIDGE_LOG_DIR: LOG_DIR,
    OPENCODE_CLI: MOCK_CLI,
    AGY_WORKER_PROXY: 'direct',
  },
});

const rl = readline.createInterface({ input: srv.stdout });
const pending = new Map();
rl.on('line', (line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return; }
  const w = pending.get(msg.id);
  if (w) { pending.delete(msg.id); w(msg); }
});

let rpcSeq = 0;
function rpc(method, params) {
  const id = ++rpcSeq;
  return new Promise((resolve, reject) => {
    pending.set(id, resolve);
    srv.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    setTimeout(() => reject(new Error(`RPC timeout: ${method}`)), 20_000);
  });
}

async function call(name, args = {}) {
  const r = await rpc('tools/call', { name, arguments: args });
  const text = r.result?.content?.[0]?.text ?? '{}';
  const parsed = JSON.parse(text);
  if (r.result?.isError) throw new Error(parsed.error || text);
  return parsed;
}

function runWaitBoard(boardId, extraArgs = []) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [BRIDGE_SCRIPT, 'wait', '--board', boardId, '--timeout', '15', '--poll', '100', ...extraArgs], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, AGY_BRIDGE_LOG_DIR: LOG_DIR },
    });
    let out = '';
    let err = '';
    child.stdout.on('data', (c) => { out += c; });
    child.stderr.on('data', (c) => { err += c; });
    child.on('close', (code) => {
      let json = null;
      try { json = JSON.parse(out); } catch { /* ignore */ }
      resolve({ code, json, out, err });
    });
  });
}

async function waitUntil(fn, timeoutMs = 10_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fn();
    if (res) return res;
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error('waitUntil timed out');
}

try {
  await rpc('initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test-board', version: '0' } });

  // 4. Standalone backward compatibility
  const standalone = await call('delegate_task', {
    prompt: 'STANDALONE_TEST',
    cwd: process.cwd(),
    mode: 'sync',
  });
  assert.equal(standalone.state, 'done');
  assert.ok(standalone.output.includes('STANDALONE_OK'));
  console.log('PASS  standalone delegate_task backward compatibility');

  // 5. Peer-to-peer @mention handoff + CLI board post + session reuse + wait --board wakeup
  const b1 = await call('board_create', {
    title: 'Handoff Test',
    goal: 'Builder hands off to Verifier via @mention',
    cwd: process.cwd(),
    monitor_enabled: false,
  });
  assert.ok(b1.board_id);

  // Bind panel to b1
  const panel1 = await call('open_panel', { board_id: b1.board_id });
  assert.equal(panel1.active_board_id, b1.board_id);
  assert.equal(panel1.board?.board_id, b1.board_id);
  console.log('PASS  open_panel({ board_id }) explicit board binding');

  // Register verifier first so it is waiting with a session_id
  await call('delegate_task', {
    board_id: b1.board_id,
    worker_name: 'verifier',
    role: 'QA Verifier',
    model: 'fast/model-1',
    cwd: process.cwd(),
    prompt: 'SCENARIO_HANDOFF_VERIFIER_INIT',
    mode: 'sync',
  });

  // Start wait --board in background before launching builder
  const waitP1 = runWaitBoard(b1.board_id);

  await call('delegate_task', {
    board_id: b1.board_id,
    worker_name: 'builder',
    role: 'Core Builder',
    model: 'strong/model-2',
    cwd: process.cwd(),
    prompt: 'SCENARIO_HANDOFF_BUILDER',
    mode: 'background',
  });

  const w1 = await waitP1;
  assert.equal(w1.code, 0, `wait --board failed: ${w1.out} ${w1.err}`);
  assert.ok(w1.json?.ok === true);

  const b1Read = await waitUntil(async () => {
    const r = await call('board_read', { board_id: b1.board_id });
    const allDone = r.workers.every((w) => w.status === 'done');
    return allDone ? r : null;
  });
  assert.ok(
    b1Read.messages.some((m) => m.from === 'verifier' && m.text.includes('SESSION_REUSED')),
    'verifier should reuse session_id on @mention wakeup; got: ' + JSON.stringify(b1Read.messages),
  );
  assert.equal(b1Read.workers.find((w) => w.name === 'verifier')?.model, 'fast/model-1');
  assert.equal(b1Read.workers.find((w) => w.name === 'builder')?.model, 'strong/model-2');
  console.log('PASS  peer-to-peer @mention handoff, CLI board post, session reuse, mixed models, wait --board');

  // Verify CLI `board read`
  const cliRead = execFileSync(process.execPath, [BRIDGE_SCRIPT, 'board', 'read', '--board', b1.board_id], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BRIDGE_LOG_DIR: LOG_DIR },
  });
  assert.ok(cliRead.includes('SESSION_REUSED') && cliRead.includes('@builder[done]'));
  console.log('PASS  CLI board read');

  // 6. Busy queueing: post @slowpoke while slowpoke is still working -> wakes after turn finishes
  const b2 = await call('board_create', {
    title: 'Busy Queue Test',
    cwd: process.cwd(),
    monitor_enabled: false,
  });
  await call('delegate_task', {
    board_id: b2.board_id,
    worker_name: 'slowpoke',
    cwd: process.cwd(),
    prompt: 'SCENARIO_SLOW_WORKER',
    mode: 'background',
  });
  await new Promise((r) => setTimeout(r, 200));
  await call('panel_post', {
    board_id: b2.board_id,
    from: 'user',
    message: '@slowpoke QUEUED_PING',
  });
  const b2Done = await waitUntil(async () => {
    const r = await call('board_read', { board_id: b2.board_id });
    return r.workers.find((w) => w.name === 'slowpoke')?.status === 'done' ? r : null;
  }, 10_000);
  assert.ok(b2Done.messages.some((m) => m.from === 'slowpoke' && m.text.includes('Handled QUEUED_PING')));
  console.log('PASS  busy queueing & panel_post wakeup');

  // 7. max_hops loop guard
  const b3 = await call('board_create', {
    title: 'Loop Guard Test',
    cwd: process.cwd(),
    max_hops: 2,
    monitor_enabled: false,
  });
  await call('delegate_task', {
    board_id: b3.board_id,
    worker_name: 'loopb',
    cwd: process.cwd(),
    prompt: 'SCENARIO_HANDOFF_VERIFIER_INIT',
    mode: 'sync',
  });
  await call('delegate_task', {
    board_id: b3.board_id,
    worker_name: 'loopa',
    cwd: process.cwd(),
    prompt: 'SCENARIO_LOOP_A',
    mode: 'background',
  });
  const b3Guard = await waitUntil(async () => {
    const r = await call('board_read', { board_id: b3.board_id });
    return r.messages.some((m) => m.from === 'system' && m.text.includes('max_hops')) ? r : null;
  }, 10_000);
  assert.ok(b3Guard.total_hops >= 2);
  // max_hops must actually stop further peer handoffs: let any in-flight turn
  // settle, then verify no new loopa/loopb traffic appeared after the guard.
  const guardSeq = b3Guard.messages.find((m) => m.from === 'system' && m.text.includes('max_hops')).seq;
  await new Promise((r) => setTimeout(r, 1200));
  const b3After = await call('board_read', { board_id: b3.board_id });
  const strayHandoffs = b3After.messages.filter(
    (m) => m.seq > guardSeq && (m.from === 'loopa' || m.from === 'loopb'),
  );
  assert.deepEqual(strayHandoffs, [], `max_hops guard did not stop handoffs: ${JSON.stringify(strayHandoffs)}`);
  assert.equal(b3After.total_hops, 2, 'hop counter must stop at max_hops');
  const maxHopAlerts = b3After.messages.filter((m) => m.from === 'system' && m.text.includes('max_hops'));
  assert.equal(maxHopAlerts.length, 1, 'max_hops alert must be emitted once without spamming');
  // Late wait --board must still wake immediately when board is paused on max_hops_notified
  const lateWaitOut = execFileSync(process.execPath, [BRIDGE_SCRIPT, 'wait', '--board', b3.board_id, '--timeout', '3'], {
    encoding: 'utf8',
    env: { ...process.env, AGY_BRIDGE_LOG_DIR: LOG_DIR },
  });
  const lateWaitJson = JSON.parse(lateWaitOut);
  assert.equal(lateWaitJson.reason, 'max_hops_reached', 'wait --board must wake on paused max_hops_notified state');
  console.log('PASS  max_hops loop guard (stops further handoffs, deduped, wakes wait)');

  // 7b. Default max_hops=12 & board_retire skips routing/hops/max_hops alerts
  const bRet = await call('board_create', {
    title: 'Retire Guard Test',
    cwd: process.cwd(),
    monitor_enabled: false,
  });
  assert.equal(bRet.max_hops, 12, 'default max_hops must be 12');
  await call('delegate_task', {
    board_id: bRet.board_id,
    worker_name: 'retiree',
    cwd: process.cwd(),
    prompt: 'SCENARIO_HANDOFF_VERIFIER_INIT',
    mode: 'sync',
  });
  const retRes = await call('board_retire', {
    board_id: bRet.board_id,
    worker_name: 'retiree',
    reason: 'Scope verified',
  });
  assert.equal(retRes.status, 'retired');
  // Even if someone @mentions @retiree on b3 (where max_hops is already reached) or bRet, it must not wake or alert
  await call('board_retire', {
    board_id: b3.board_id,
    worker_name: 'loopb',
    reason: 'Done with loopb',
  });
  await call('board_post', {
    board_id: b3.board_id,
    from: 'loopa',
    message: 'Summary mentioning @loopb after retire',
  });
  await new Promise((r) => setTimeout(r, 500));
  const b3AfterRetire = await call('board_read', { board_id: b3.board_id });
  assert.equal(
    b3AfterRetire.messages.filter((m) => m.from === 'system' && m.text.includes('max_hops')).length,
    1,
    'mentioning a retired worker must not trigger max_hops alert',
  );
  assert.equal(b3AfterRetire.total_hops, 2, 'mentioning a retired worker must not increment total_hops');
  console.log('PASS  default max_hops=12 & board_retire skips routing/hops/alerts');

  // 8. Silent-threshold monitor trigger
  const b4 = await call('board_create', {
    title: 'Monitor Test',
    cwd: process.cwd(),
    monitor_enabled: true,
    monitor_model: 'cheap/monitor-model',
    monitor_idle_sec: 1,
  });
  await call('delegate_task', {
    board_id: b4.board_id,
    worker_name: 'stalled',
    cwd: process.cwd(),
    prompt: 'SCENARIO_STALL_WORKER',
    mode: 'sync',
  });
  const b4Mon = await waitUntil(async () => {
    const r = await call('board_read', { board_id: b4.board_id });
    return r.messages.some((m) => m.from === 'monitor' && m.text.includes('@coordinator')) ? r : null;
  }, 10_000);
  assert.ok(b4Mon.messages.some((m) => m.from === 'monitor' && m.text.includes('@coordinator')));
  const monitorWorker = b4Mon.workers.find((w) => w.name === 'monitor');
  assert.ok(monitorWorker && monitorWorker.job_count >= 1, 'monitor worker should have run a check job');
  assert.equal(typeof b4Mon.monitor.checks, 'number');
  await call('board_close', { board_id: b4.board_id, status: 'done', summary: 'Closed after test' });
  console.log('PASS  silent-threshold monitor worker trigger & board_close');

  // 9. M2: monitor cap stops after max_checks and [no-action] does not refresh last_activity_at
  const b5m = await call('board_create', {
    title: 'Monitor Cap Test',
    goal: 'MONITOR_NOOP',
    cwd: process.cwd(),
    monitor_enabled: true,
    monitor_model: 'cheap/monitor-model',
    monitor_idle_sec: 1,
    monitor_max_checks: 1,
  });
  await call('delegate_task', {
    board_id: b5m.board_id,
    worker_name: 'stalled',
    cwd: process.cwd(),
    prompt: 'SCENARIO_STALL_WORKER',
    mode: 'sync',
  });
  const afterFirstCheck = await waitUntil(() => {
    const meta = loadBoardMeta(LOG_DIR, b5m.board_id);
    return meta?.monitor?.checks >= 1 && meta.monitor.state === 'watching' ? meta : null;
  }, 15_000);
  const activityAfterNoAction = afterFirstCheck.last_activity_at;
  await new Promise((r) => setTimeout(r, 500));
  const quietMeta = loadBoardMeta(LOG_DIR, b5m.board_id);
  assert.equal(
    quietMeta.last_activity_at,
    activityAfterNoAction,
    'monitor [no-action] must not refresh meta.last_activity_at',
  );
  await waitUntil(() => {
    const meta = loadBoardMeta(LOG_DIR, b5m.board_id);
    return meta?.monitor?.state === 'stopped' ? meta : null;
  }, 20_000);
  await new Promise((r) => setTimeout(r, 1200));
  const capEscalations = readBoardMessages(LOG_DIR, b5m.board_id).filter((m) => m.text.includes('max_checks'));
  assert.equal(capEscalations.length, 1, 'monitor must post a single exhaustion escalation');
  await call('board_close', { board_id: b5m.board_id, status: 'done', summary: 'Monitor cap verified' });
  console.log('PASS  M2 monitor max_checks cap & [no-action] activity guard');

  // 10. M6/M9: duplicate board_id and closed-board guards
  await assert.rejects(
    call('board_create', { title: 'Duplicate', board_id: b4.board_id, cwd: process.cwd(), monitor_enabled: false }),
    /board already exists/,
  );
  await assert.rejects(
    call('board_post', { board_id: b4.board_id, message: 'late post' }),
    /not active/,
  );
  await assert.rejects(
    call('panel_post', { board_id: b4.board_id, message: 'late panel post' }),
    /not active/,
  );
  await assert.rejects(
    call('delegate_task', { board_id: b4.board_id, worker_name: 'latecomer', prompt: 'LATE_TASK', mode: 'sync' }),
    /not active/,
  );
  console.log('PASS  M6/M9 duplicate board_id & closed-board guards');

  // 11. panel_snapshot returns structured board + timeline + boards switcher
  const snap = await call('panel_snapshot', { board_id: b1.board_id });
  assert.equal(snap.board.board_id, b1.board_id);
  assert.ok(snap.boards.length >= 4);
  assert.ok(snap.board.messages.length >= 3);
  console.log('PASS  panel_snapshot board switcher & timeline payload');

  // 12. C2: a restarted bridge recovers an active board and routes missed messages
  const b7 = await call('board_create', { title: 'Restart Recovery', cwd: process.cwd(), monitor_enabled: false });
  await call('delegate_task', {
    board_id: b7.board_id,
    worker_name: 'recoverer',
    cwd: process.cwd(),
    prompt: 'SCENARIO_RECOVERY_INIT',
    mode: 'sync',
  });
  await waitUntil(
    () => readBoardMessages(LOG_DIR, b7.board_id).some((m) => m.from === 'recoverer' && m.text.includes('standing by')),
    10_000,
  );
  const persistedMeta = loadBoardMeta(LOG_DIR, b7.board_id);
  assert.equal(typeof persistedMeta.processed_seq, 'number', 'meta.json must persist processed_seq');
  // Stop the live bridge, then post while it is down (as a worker/CLI would).
  const srvClosed = new Promise((r) => srv.once('close', r));
  rl.close();
  srv.kill();
  await srvClosed;
  const downPost = appendBoardMessage(LOG_DIR, b7.board_id, {
    from: 'coordinator',
    kind: 'message',
    text: '@recoverer RECOVERY_PING while the bridge was down',
  });
  assert.ok(downPost.seq > persistedMeta.processed_seq, 'missed message must be past the persisted cursor');

  const srv2 = spawn(process.execPath, [BRIDGE_SCRIPT], {
    stdio: ['pipe', 'pipe', 'inherit'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      AGY_BRIDGE_LOG_DIR: LOG_DIR,
      OPENCODE_CLI: MOCK_CLI,
      AGY_WORKER_PROXY: 'direct',
    },
  });
  try {
    const recovered = await waitUntil(() => {
      const msgs = readBoardMessages(LOG_DIR, b7.board_id);
      return msgs.some((m) => m.from === 'recoverer' && m.text.includes('recovered RECOVERY_PING')) ? msgs : null;
    }, 20_000);
    assert.ok(recovered.length > 0);
    const recoveredMeta = loadBoardMeta(LOG_DIR, b7.board_id);
    assert.ok(recoveredMeta.processed_seq >= downPost.seq, 'processed_seq must advance after recovery routing');
  } finally {
    srv2.kill();
  }
  console.log('PASS  C2 bridge restart recovers active board & routes missed messages');

  console.log('\nALL BOARD & HANDOFF TESTS PASSED');
} finally {
  rl.close();
  srv.kill();
  try { rmSync(TMP_ROOT, { recursive: true, force: true }); } catch { /* ignore */ }
}
process.exit(0);
