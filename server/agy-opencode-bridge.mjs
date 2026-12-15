#!/usr/bin/env node
/**
 * agy-opencode-bridge
 * Minimal, dependency-free MCP (stdio) server that lets Antigravity delegate work
 * to OpenCode workers via `opencode run --format json`.
 *
 * Transport: MCP stdio = one JSON-RPC 2.0 message per line.
 */

import { spawn, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import net from 'node:net';
import {
  existsSync, mkdirSync, appendFileSync, readdirSync,
  readFileSync, writeFileSync, renameSync, watch, statSync, realpathSync,
} from 'node:fs';
import { dirname, basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir, tmpdir } from 'node:os';
import {
  RESERVED_NAMES,
  normalizeWorkerName,
  parseMentions,
  hasDoneTag,
  boardDir,
  boardMessagesPath,
  boardWakeupPath,
  createBoard as createBoardOnDisk,
  loadBoardMeta,
  saveBoardMeta,
  listBoards as listBoardsOnDisk,
  readBoardMessages,
  getLastSeq,
  appendBoardMessage,
  writeWakeupSignal,
  readWakeupSignal,
  formatBoardTranscript,
} from './board-store.mjs';

const VERSION = '0.9.2';
const GITHUB_REPO = 'ghost7128/antigravity-opencode-worker';
const SCRIPT_PATH = fileURLToPath(import.meta.url);
const PANEL_URI = 'ui://opencode-worker/panel.html';
const PANEL_HTML_PATH = join(dirname(SCRIPT_PATH), 'panel.html');

// ---------------------------------------------------------------- config

/** Newest opencode-cli binary shipped inside the OpenCode desktop app, if present. */
function desktopBundledCli(env = process.env, platform = process.platform) {
  const cliName = platform === 'win32' ? 'opencode-cli.exe' : 'opencode-cli';
  const base = join(env.APPDATA || '', 'ai.opencode.desktop', 'cli');
  if (env.APPDATA && existsSync(base)) {
    try {
      const dirs = readdirSync(base, { withFileTypes: true })
        .filter((d) => d.isDirectory())
        .map((d) => d.name)
        .sort()
        .reverse();
      for (const d of dirs) {
        const exe = join(base, d, cliName);
        if (existsSync(exe)) return exe;
      }
    } catch { /* ignore */ }
  }
  return null;
}

export function buildCliCandidates(opts = {}) {
  const env = opts.env || process.env;
  const platform = opts.platform || process.platform;
  const home = opts.home || homedir();
  const isWin = platform === 'win32';
  const binName = isWin ? 'opencode.exe' : 'opencode';
  const cliName = isWin ? 'opencode-cli.exe' : 'opencode-cli';
  const bundled = opts.desktopCli !== undefined ? opts.desktopCli : desktopBundledCli(env, platform);
  return [
    env.OPENCODE_CLI,
    join(home, '.opencode', 'bin', binName),
    env.LOCALAPPDATA ? join(env.LOCALAPPDATA, 'Programs', 'opencode', binName) : null,
    bundled,
    isWin && env.LOCALAPPDATA
      ? join(env.LOCALAPPDATA, 'Programs', 'ai.opencode.desktop', 'resources', cliName)
      : null,
    platform === 'darwin'
      ? '/Applications/OpenCode.app/Contents/Resources/opencode-cli'
      : null,
    'opencode',
  ].filter(Boolean);
}

const DEFAULT_CWD = process.env.AGY_BRIDGE_CWD || process.cwd();
const LOG_DIR = process.env.AGY_BRIDGE_LOG_DIR || join(tmpdir(), 'agy-opencode-bridge');
const SYNC_TIMEOUT_MS = Number(process.env.AGY_BRIDGE_TIMEOUT_MS || 900_000);
const MAX_RETURN_CHARS = Number(process.env.AGY_BRIDGE_MAX_CHARS || 16_000);
let activeModel = process.env.AGY_BRIDGE_MODEL || '';
let cachedModels = { at: 0, list: [] };
let cachedUpdate = { at: 0, data: null };

function isNewerSemver(latest, current) {
  const parse = (v) => String(v || '').replace(/^v/i, '').split('.').map((n) => parseInt(n, 10) || 0);
  const a = parse(latest);
  const b = parse(current);
  for (let i = 0; i < 3; i++) {
    if ((a[i] || 0) > (b[i] || 0)) return true;
    if ((a[i] || 0) < (b[i] || 0)) return false;
  }
  return false;
}

async function checkLatestRelease(force = false) {
  const now = Date.now();
  if (!force && cachedUpdate.data && now - cachedUpdate.at < 6 * 3600_000) {
    return cachedUpdate.data;
  }
  const fallback = { ok: true, current: VERSION, latest: VERSION, has_update: false, url: `https://github.com/${GITHUB_REPO}/releases` };
  try {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 4000);
    const res = await fetch(`https://api.github.com/repos/${GITHUB_REPO}/releases/latest`, {
      headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'agy-opencode-bridge' },
      signal: ac.signal,
    });
    clearTimeout(timer);
    if (!res.ok) return fallback;
    const json = await res.json();
    const latest = String(json.tag_name || '').replace(/^v/i, '') || VERSION;
    const data = {
      ok: true,
      current: VERSION,
      latest,
      has_update: isNewerSemver(latest, VERSION),
      url: json.html_url || fallback.url,
    };
    cachedUpdate = { at: now, data };
    return data;
  } catch {
    return fallback;
  }
}

/**
 * Execution runtime for OpenCode workers:
 *   local (default) | docker | wsl
 *
 * Auto-inferred when AGY_DOCKER_CONTAINER or AGY_WSL_DISTRO is set.
 */
const DOCKER_CONTAINER = process.env.AGY_DOCKER_CONTAINER || '';
const DOCKER_BIN = process.env.AGY_DOCKER_BIN || 'docker';
const WSL_DISTRO = process.env.AGY_WSL_DISTRO || '';
const OPENCODE_ATTACH = process.env.AGY_OPENCODE_ATTACH || '';
const PATH_MAP_RAW = process.env.AGY_PATH_MAP || process.env.AGY_CONTAINER_WORKDIR_MAP || '';
const RUNTIME = (
  process.env.AGY_RUNTIME ||
  (DOCKER_CONTAINER ? 'docker' : (WSL_DISTRO ? 'wsl' : 'local'))
).toLowerCase();

export function parsePathMap(raw) {
  if (!raw || !raw.trim()) return null;
  const s = raw.trim();
  const eq = s.indexOf('=');
  if (eq > 0) return { host: s.slice(0, eq), remote: s.slice(eq + 1) };
  // Fallback for POSIX `/host/path:/container/path` (avoid splitting Windows drive `C:\`)
  const colon = s.indexOf(':', 2);
  if (colon > 0) return { host: s.slice(0, colon), remote: s.slice(colon + 1) };
  return null;
}

const PATH_MAP = parsePathMap(PATH_MAP_RAW);

export function winToWslPath(p) {
  const m = String(p || '').match(/^([a-zA-Z]):[\\/](.*)$/);
  if (!m) return String(p || '').replace(/\\/g, '/');
  return `/mnt/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}`;
}

export function mapHostToRemotePath(hostPath, opts = {}) {
  const pathMap = opts.pathMap !== undefined ? opts.pathMap : PATH_MAP;
  const runtime = opts.runtime || RUNTIME;
  const norm = String(hostPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
  if (pathMap) {
    const h = pathMap.host.replace(/\\/g, '/').replace(/\/+$/, '');
    const r = pathMap.remote.replace(/\\/g, '/').replace(/\/+$/, '');
    if (norm.toLowerCase() === h.toLowerCase()) return r;
    if (norm.toLowerCase().startsWith(h.toLowerCase() + '/')) {
      return r + norm.slice(h.length);
    }
  }
  if (runtime === 'wsl') return winToWslPath(hostPath);
  return norm;
}

export function buildSpawnSpec(opencodeArgs, cwd, opts = {}) {
  const runtime = (opts.runtime || RUNTIME).toLowerCase();
  const dockerContainer = opts.dockerContainer !== undefined ? opts.dockerContainer : DOCKER_CONTAINER;
  const dockerBin = opts.dockerBin || DOCKER_BIN;
  const wslDistro = opts.wslDistro !== undefined ? opts.wslDistro : WSL_DISTRO;
  const pathMap = opts.pathMap !== undefined ? opts.pathMap : PATH_MAP;
  const remoteCli = opts.cli || process.env.OPENCODE_CLI || (runtime === 'local' ? pickCli() : 'opencode');
  if (runtime === 'docker') {
    if (!dockerContainer) throw new Error('AGY_DOCKER_CONTAINER is required when AGY_RUNTIME=docker');
    const remoteCwd = mapHostToRemotePath(cwd, { pathMap, runtime });
    const args = ['exec'];
    if (remoteCwd) args.push('-w', remoteCwd);
    args.push(dockerContainer, remoteCli, ...opencodeArgs);
    return { cmd: dockerBin, args, spawnCwd: undefined, remoteCwd };
  }
  if (runtime === 'wsl') {
    const remoteCwd = mapHostToRemotePath(cwd, { pathMap, runtime });
    const args = [];
    if (wslDistro) args.push('-d', wslDistro);
    if (remoteCwd) args.push('--cd', remoteCwd);
    args.push('--', remoteCli, ...opencodeArgs);
    return { cmd: 'wsl.exe', args, spawnCwd: undefined, remoteCwd };
  }
  if (/\.(?:mjs|cjs|js)$/i.test(remoteCli)) {
    return { cmd: process.execPath, args: [remoteCli, ...opencodeArgs], spawnCwd: cwd, remoteCwd: cwd };
  }
  return { cmd: remoteCli, args: opencodeArgs, spawnCwd: cwd, remoteCwd: cwd };
}

/**
 * Worker egress policy. The orchestrator may run behind a proxy that workers
 * should not blindly inherit.
 *
 *   auto (default) | inherit | direct | http://host:port | socks5://host:port
 *
 * `auto` probes `AGY_WORKER_PROXY_URL` (if configured) and falls back to a
 * direct connection when nothing is listening there.
 */
const WORKER_PROXY_POLICY = process.env.AGY_WORKER_PROXY || 'auto';
const WORKER_PROXY_PROBE_URL = process.env.AGY_WORKER_PROXY_URL || '';

const PROXY_KEYS = ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'];

function probeTcp(url, timeoutMs = 400) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(url); } catch { return resolve(false); }
    const port = Number(u.port || (u.protocol.startsWith('socks') ? 1080 : 80));
    if (!u.hostname || !port) return resolve(false);
    const sock = net.connect({ host: u.hostname, port });
    let settled = false;
    const done = (ok) => {
      if (settled) return;
      settled = true;
      sock.destroy();
      resolve(ok);
    };
    sock.setTimeout(timeoutMs);
    sock.once('connect', () => done(true));
    sock.once('timeout', () => done(false));
    sock.once('error', () => done(false));
  });
}

async function workerEnv() {
  const env = { ...process.env };
  if (WORKER_PROXY_POLICY === 'inherit') return { env, used: 'inherit' };

  let target = null;
  if (/^(https?|socks5h?):\/\//i.test(WORKER_PROXY_POLICY)) {
    target = WORKER_PROXY_POLICY;
  } else if (WORKER_PROXY_POLICY !== 'direct') {
    target = WORKER_PROXY_PROBE_URL; // auto
  }
  if (target && !(await probeTcp(target))) target = null;

  for (const k of PROXY_KEYS) delete env[k];
  if (target) for (const k of PROXY_KEYS) env[k] = target;
  if (!env.NO_PROXY && !env.no_proxy) {
    env.NO_PROXY = env.no_proxy = 'localhost,127.0.0.1,::1,192.168.0.0/16,10.0.0.0/8,172.16.0.0/12';
  }
  return { env, used: target || 'direct' };
}

let resolvedCli = null;

function resolveCli() {
  if (resolvedCli) return resolvedCli;
  let bare = null;
  for (const c of buildCliCandidates()) {
    if (c.includes('\\') || c.includes('/')) {
      // absolute paths must exist
      if (existsSync(c)) return (resolvedCli = c);
    } else if (!bare) {
      // remember the first bare command name, prefer a real file over it
      bare = c;
    }
  }
  return (resolvedCli = bare || 'opencode');
}

/**
 * The OpenCode desktop app drops a new `cli/<version>-x64/` directory on update
 * and removes the old one, so a cached absolute path can go stale while the
 * bridge is still running. Re-resolve when the remembered binary disappeared.
 */
function pickCli() {
  const c = resolveCli();
  if ((c.includes('\\') || c.includes('/')) && !existsSync(c)) {
    resolvedCli = null;
    return resolveCli();
  }
  return c;
}

function ensureLogDir() {
  try { mkdirSync(LOG_DIR, { recursive: true }); } catch { /* ignore */ }
  return LOG_DIR;
}

// ---------------------------------------------------------------- jobs

/** @type {Map<string, any>} */
const jobs = new Map();

/** @type {Map<string, { meta: any, processedSeq: number, watcher: any, pollTimer: any, monitorTimer: any }>} */
const boards = new Map();
let activeBoardId = null;

function loadHistoryBoards() {
  try {
    const list = listBoardsOnDisk(LOG_DIR, 30);
    for (const meta of list) {
      const lastSeq = getLastSeq(LOG_DIR, meta.board_id);
      boards.set(meta.board_id, {
        meta,
        // Prefer the persisted high-water mark so a restarted bridge replays
        // only messages it never routed, then persist forward as it advances.
        processedSeq: typeof meta.processed_seq === 'number' ? meta.processed_seq : lastSeq,
        watcher: null,
        pollTimer: null,
        monitorTimer: null,
      });
      if (!activeBoardId && meta.status === 'active') {
        activeBoardId = meta.board_id;
      }
    }
    if (!activeBoardId && list.length > 0) {
      activeBoardId = list[0].board_id;
    }

    // Restart recovery: re-arm watchers/monitor timers for live boards and
    // route any messages that arrived while this bridge was down.
    for (const meta of list) {
      if (meta.status !== 'active') continue;
      ensureBoardWatcher(meta.board_id);
      try { processNewBoardMessages(meta.board_id); } catch { /* ignore */ }
    }
  } catch { /* ignore */ }
}

function getBoardState(boardId) {
  if (!boardId) return null;
  let st = boards.get(boardId);
  if (st) return st;
  const meta = loadBoardMeta(LOG_DIR, boardId);
  if (!meta) return null;
  st = {
    meta,
    processedSeq: typeof meta.processed_seq === 'number' ? meta.processed_seq : getLastSeq(LOG_DIR, boardId),
    watcher: null,
    pollTimer: null,
    monitorTimer: null,
  };
  boards.set(boardId, st);
  return st;
}

function nonMonitorWorkers(meta) {
  return Object.values(meta?.workers || {}).filter((w) => w.name !== 'monitor');
}

function checkAllWorkersDone(meta) {
  const list = nonMonitorWorkers(meta);
  return list.length > 0 && list.every((w) => w.status === 'done' || w.status === 'retired');
}

function stopBoardTimers(st) {
  if (!st) return;
  if (st.watcher) {
    try { st.watcher.close(); } catch { /* ignore */ }
    st.watcher = null;
  }
  if (st.pollTimer) {
    clearInterval(st.pollTimer);
    st.pollTimer = null;
  }
  if (st.monitorTimer) {
    clearInterval(st.monitorTimer);
    st.monitorTimer = null;
  }
}

function ensureBoardWatcher(boardId) {
  const st = getBoardState(boardId);
  if (!st || st.meta.status !== 'active') return;
  const msgPath = boardMessagesPath(LOG_DIR, boardId);
  if (!st.watcher) {
    try {
      st.watcher = watch(dirname(msgPath), (_ev, filename) => {
        if (!filename || String(filename) === 'board.jsonl') {
          processNewBoardMessages(boardId);
        }
      });
      st.watcher.on('error', () => { /* fallback polling handles it */ });
    } catch { /* ignore */ }
  }
  if (!st.pollTimer) {
    st.pollTimer = setInterval(() => {
      if (st.meta.status !== 'active') {
        stopBoardTimers(st);
        return;
      }
      processNewBoardMessages(boardId);
    }, 800);
  }
  if (st.meta.monitor?.enabled && !st.monitorTimer) {
    const checkMs = Math.min(15_000, Math.max(500, (st.meta.monitor.idle_sec || 180) * 250));
    st.monitorTimer = setInterval(() => {
      maybeTriggerMonitor(boardId).catch(() => {});
    }, checkMs);
  }
}

function buildWorkerProtocolPrefix(meta, workerName) {
  const teammates = Object.values(meta.workers || {})
    .filter((w) => w.name !== workerName && w.name !== 'monitor' && w.status !== 'retired')
    .map((w) => `@${w.name}`);
  const retired = Object.values(meta.workers || {})
    .filter((w) => w.name !== workerName && w.name !== 'monitor' && w.status === 'retired')
    .map((w) => `@${w.name}`);
  const remoteScript = mapHostToRemotePath(SCRIPT_PATH);
  return [
    `[WARBAND SHARED BOARD PROTOCOL]`,
    `Board: ${meta.board_id} (${meta.title})`,
    `Your roster name: @${workerName}`,
    teammates.length ? `Teammates: ${teammates.join(', ')}` : `Teammates: (none yet)`,
    retired.length ? `Retired (do not @mention): ${retired.join(', ')}` : null,
    `Coordinator: @coordinator`,
    `Read board: node "${remoteScript}" board read`,
    `Post to board: node "${remoteScript}" board post "<message>"`,
    `Rules:`,
    `- Reference prior posts with #seq (e.g. #2).`,
    `- Only @mention a teammate when they need to take action (the bridge wakes them automatically); for [done] summaries, @coordinator only and do not @mention retired teammates.`,
    `- Include [done] when your assigned scope is completely finished and verified.`,
    `- Even if you do not run the CLI command, ending your reply with @mention or [done] will be auto-posted by the bridge.`,
    `[END PROTOCOL]`,
  ].filter(Boolean).join('\n');
}

function boardWorkerEnv(baseEnv, boardId, workerName) {
  return {
    ...baseEnv,
    AGY_BOARD_ID: boardId,
    AGY_BOARD_DIR: mapHostToRemotePath(boardDir(LOG_DIR, boardId)),
    AGY_WORKER_NAME: workerName,
    AGY_BRIDGE_SCRIPT: mapHostToRemotePath(SCRIPT_PATH),
    AGY_BRIDGE_LOG_DIR: mapHostToRemotePath(LOG_DIR),
  };
}

function buildWakeupPrompt(meta, workerName, queuedMessages) {
  const recent = readBoardMessages(LOG_DIR, meta.board_id, { limit: 10 });
  const incoming = queuedMessages
    .map((m) => `#${m.seq} from @${m.from}: ${m.text}`)
    .join('\n');
  return [
    buildWorkerProtocolPrefix(meta, workerName),
    '',
    `You were woken up on board ${meta.board_id} by new message(s):`,
    incoming,
    '',
    `Recent board context:`,
    formatBoardTranscript(recent, 5000),
    '',
    `Handle the request above. Post your result/handoff via \`node "$AGY_BRIDGE_SCRIPT" board post "..."\` (or end your reply with @teammate / @coordinator / [done]).`,
  ].join('\n');
}

async function wakeWorker(boardId, workerName) {
  const st = getBoardState(boardId);
  if (!st || st.meta.status !== 'active') return null;
  const worker = st.meta.workers?.[workerName];
  if (!worker || worker.status === 'working' || worker.status === 'retired') return null;
  if (!Array.isArray(worker.pending_queue) || worker.pending_queue.length === 0) return null;

  // Resolve the worker environment BEFORE mutating any worker/board state so a
  // proxy probe failure cannot leave the worker stuck in `working`.
  let envRes;
  try {
    envRes = await workerEnv();
  } catch (e) {
    postWakeFailure(st, workerName, e);
    return null;
  }
  const { env, used } = envRes;

  const queued = worker.pending_queue.splice(0, worker.pending_queue.length);
  const fromPeer = queued.some((m) => m.from !== 'coordinator' && m.from !== 'user');
  const prevLastActivity = st.meta.last_activity_at;
  worker.status = 'working';
  worker.last_active_at = Date.now();
  st.meta.last_activity_at = Date.now();
  if (fromPeer) {
    worker.hops = (worker.hops || 0) + 1;
    st.meta.total_hops = (st.meta.total_hops || 0) + 1;
  }
  saveBoardMeta(LOG_DIR, st.meta);

  const prompt = buildWakeupPrompt(st.meta, workerName, queued);
  const startSeq = getLastSeq(LOG_DIR, boardId);
  let job;
  try {
    job = startJob({
      prompt,
      cwd: worker.cwd || st.meta.cwd || DEFAULT_CWD,
      agent: worker.agent || process.env.AGY_BRIDGE_AGENT || undefined,
      model: worker.model || activeModel || undefined,
      sessionId: worker.session_id || undefined,
      worktree: worker.session_id ? false : worker.worktree,
      title: `${workerName} (wakeup #${queued[queued.length - 1].seq})`,
      auto: true,
      env: boardWorkerEnv(env, boardId, workerName),
      workerProxy: used,
      boardId,
      workerName,
      boardStartSeq: startSeq,
    });
  } catch (e) {
    // Restore the queue in order and mark the worker as errored so the next
    // attempt (or coordinator) can see what happened instead of hanging.
    worker.pending_queue = [...queued, ...(worker.pending_queue || [])];
    worker.status = 'error';
    if (fromPeer) {
      worker.hops = Math.max(0, (worker.hops || 0) - 1);
      st.meta.total_hops = Math.max(0, (st.meta.total_hops || 0) - 1);
    }
    st.meta.last_activity_at = prevLastActivity;
    saveBoardMeta(LOG_DIR, st.meta);
    postWakeFailure(st, workerName, e);
    return null;
  }

  worker.current_job_id = job.id;
  if (!Array.isArray(worker.job_ids)) worker.job_ids = [];
  worker.job_ids.push(job.id);
  saveBoardMeta(LOG_DIR, st.meta);
  return job;
}

/**
 * Record (and visibly surface) a system-level board error without leaving the
 * board in a transient working/checking state.
 */
function postSystemError(st, text) {
  let seq = getLastSeq(LOG_DIR, st.meta.board_id);
  try {
    writeWakeupSignal(LOG_DIR, st.meta.board_id, {
      seq,
      reason: 'system_error',
      from: 'system',
      message: text,
      all_done: false,
    });
    const rec = appendBoardMessage(LOG_DIR, st.meta.board_id, {
      from: 'system',
      kind: 'system',
      text,
    });
    seq = rec.seq;
  } catch { /* best effort */ }
  return seq;
}

/**
 * Record a wake failure for a specific worker.
 */
function postWakeFailure(st, workerName, err) {
  const detail = String(err?.message || err || 'unknown error').slice(-400);
  postSystemError(st, `@coordinator failed to wake @${workerName}: ${detail}`);
}

async function maybeTriggerMonitor(boardId) {
  const st = getBoardState(boardId);
  if (!st || st.meta.status !== 'active') return;
  const mon = st.meta.monitor;
  if (!mon?.enabled || mon.state === 'checking' || mon.state === 'stopped') return;
  const workersList = nonMonitorWorkers(st.meta);
  if (workersList.length === 0) return;
  if (checkAllWorkersDone(st.meta)) {
    mon.state = 'stopped';
    saveBoardMeta(LOG_DIR, st.meta);
    stopBoardTimers(st);
    return;
  }

  const now = Date.now();
  const lastActivity = Math.max(st.meta.last_activity_at || 0, mon.last_check_at || 0);
  const idleMs = (mon.idle_sec || 180) * 1000;
  const maxChecks = typeof mon.max_checks === 'number' && mon.max_checks >= 1 ? mon.max_checks : 5;
  const checks = mon.checks || 0;

  // Exponential backoff: idle_sec * min(8, 2^checks) seconds between checks.
  if (now - lastActivity < idleMs * Math.min(8, 2 ** checks)) return;

  if (checks >= maxChecks) {
    // Cap reached: stop pinging the monitor model and escalate exactly once.
    mon.state = 'stopped';
    saveBoardMeta(LOG_DIR, st.meta);
    if (st.monitorTimer) {
      clearInterval(st.monitorTimer);
      st.monitorTimer = null;
    }
    const seq = postSystemError(
      st,
      `@coordinator monitor exhausted max_checks (${maxChecks}) without receiving [done]; the board still has unfinished workers.`,
    );
    st.processedSeq = Math.max(st.processedSeq, seq);
    st.meta.processed_seq = st.processedSeq;
    saveBoardMeta(LOG_DIR, st.meta);
    writeWakeupSignal(LOG_DIR, boardId, {
      seq,
      reason: 'monitor_exhausted',
      from: 'system',
      message: `monitor max_checks (${maxChecks}) reached`,
      all_done: false,
    });
    return;
  }

  // Resolve the worker environment BEFORE touching monitor state so a proxy
  // probe failure cannot leave the monitor stuck in `checking`.
  let envRes;
  try {
    envRes = await workerEnv();
  } catch (e) {
    postSystemError(st, `@coordinator monitor check failed: ${String(e?.message || e).slice(-400)}`);
    return;
  }
  const { env, used } = envRes;

  const prevCheckAt = mon.last_check_at || 0;
  mon.state = 'checking';
  mon.last_check_at = now;
  mon.checks = checks + 1;
  if (!st.meta.workers.monitor) {
    st.meta.workers.monitor = {
      name: 'monitor',
      role: 'Stall Monitor',
      model: mon.model || activeModel || '',
      agent: '',
      worktree: false,
      cwd: st.meta.cwd || DEFAULT_CWD,
      session_id: null,
      current_job_id: null,
      job_ids: [],
      status: 'working',
      hops: 0,
      pending_queue: [],
      last_active_at: now,
      last_seq: 0,
    };
  } else {
    st.meta.workers.monitor.status = 'working';
    st.meta.workers.monitor.last_active_at = now;
  }
  saveBoardMeta(LOG_DIR, st.meta);

  const recent = readBoardMessages(LOG_DIR, boardId, { limit: 12 });
  const rosterLines = workersList.map((w) => {
    const j = w.current_job_id ? jobs.get(w.current_job_id) : null;
    const idleSec = Math.floor((now - (j?.lastEventAt || w.last_active_at || now)) / 1000);
    const recentAct = j?.parts?.filter((x) => x.t === 'tool').slice(-2).map((x) => `${x.name} ${x.target || ''}`.trim()).join('; ');
    return `- @${w.name} (${w.role || w.name}): status=${w.status}, idle=${idleSec}s, queued=${w.pending_queue?.length || 0}${recentAct ? `, last=${recentAct}` : ''}`;
  }).join('\n');

  const prompt = [
    buildWorkerProtocolPrefix(st.meta, 'monitor'),
    '',
    `You are the Warband Stall Monitor. The board has had no new messages for >= ${mon.idle_sec}s while work is still unfinished.`,
    `Goal: ${st.meta.goal || st.meta.title}`,
    `Worker Roster:`,
    rosterLines,
    '',
    `Recent board transcript:`,
    formatBoardTranscript(recent, 4000),
    '',
    `Instructions:`,
    `- Identify who is stalled or dropped a handoff.`,
    `- Post ONE short actionable message mentioning the exact @<worker> who can unstick it, OR @coordinator if orchestrator/human intervention is required.`,
    `- If everything is legitimately running and healthy, reply with exactly: [no-action]`,
  ].join('\n');

  const startSeq = getLastSeq(LOG_DIR, boardId);
  const monWorker = st.meta.workers.monitor;
  let job;
  try {
    job = startJob({
      prompt,
      cwd: st.meta.cwd || DEFAULT_CWD,
      model: mon.model || monWorker.model || activeModel || undefined,
      sessionId: monWorker.session_id || undefined,
      worktree: false,
      title: `monitor check #${mon.checks}`,
      auto: true,
      env: boardWorkerEnv(env, boardId, 'monitor'),
      workerProxy: used,
      boardId,
      workerName: 'monitor',
      boardStartSeq: startSeq,
    });
  } catch (e) {
    mon.state = 'watching';
    mon.checks = checks;
    mon.last_check_at = prevCheckAt;
    monWorker.status = 'waiting';
    saveBoardMeta(LOG_DIR, st.meta);
    postSystemError(st, `@coordinator monitor check failed: ${String(e?.message || e).slice(-400)}`);
    return;
  }
  monWorker.current_job_id = job.id;
  if (!Array.isArray(monWorker.job_ids)) monWorker.job_ids = [];
  monWorker.job_ids.push(job.id);
  saveBoardMeta(LOG_DIR, st.meta);
}

function processNewBoardMessages(boardId, opts = {}) {
  const st = getBoardState(boardId);
  if (!st) return [];
  const newMsgs = readBoardMessages(LOG_DIR, boardId, { sinceSeq: st.processedSeq });
  if (newMsgs.length === 0) return [];

  for (const msg of newMsgs) {
    st.processedSeq = Math.max(st.processedSeq, msg.seq);
    st.meta.last_activity_at = Date.now();

    // Any human/worker/system activity resets monitor backoff so only genuinely
    // silent boards escalate. Monitor's own posts must not reset the counter.
    if (st.meta.monitor && msg.from !== 'monitor') {
      st.meta.monitor.checks = 0;
    }

    if (msg.from === 'coordinator' || msg.from === 'user') {
      st.meta.max_hops_notified = false;
    }

    const sender = st.meta.workers?.[msg.from];
    if (sender) {
      sender.last_seq = msg.seq;
      sender.last_active_at = Date.now();
      if (hasDoneTag(msg.text)) {
        sender.posted_done = true;
        if (sender.status !== 'working') sender.status = 'done';
      }
    }

    if (opts.skipRoutingSeqs?.has(msg.seq) || st.meta.status !== 'active') {
      continue;
    }

    const targets = new Set();
    for (const m of (msg.mentions || [])) {
      if (m === 'all') {
        for (const w of nonMonitorWorkers(st.meta)) {
          if (w.name !== msg.from) targets.add(w.name);
        }
      } else if (m !== msg.from) {
        targets.add(m);
      }
    }

    for (const target of targets) {
      if (target === 'coordinator') {
        writeWakeupSignal(LOG_DIR, boardId, {
          seq: msg.seq,
          reason: 'mention_coordinator',
          from: msg.from,
          message: msg.text.slice(0, 1000),
          all_done: checkAllWorkersDone(st.meta),
        });
        continue;
      }

      const targetWorker = st.meta.workers?.[target];
      if (!targetWorker || targetWorker.status === 'retired') continue;

      const isPeerHandoff = msg.from !== 'coordinator' && msg.from !== 'user';
      if (isPeerHandoff && (st.meta.total_hops || 0) >= (st.meta.max_hops || 12)) {
        if (!st.meta.max_hops_notified) {
          st.meta.max_hops_notified = true;
          const warn = appendBoardMessage(LOG_DIR, boardId, {
            from: 'system',
            kind: 'system',
            text: `@coordinator max_hops (${st.meta.max_hops}) reached; paused further peer auto-handoffs (first blocked: @${target} from #${msg.seq}).`,
          });
          st.processedSeq = Math.max(st.processedSeq, warn.seq);
          writeWakeupSignal(LOG_DIR, boardId, {
            seq: warn.seq,
            reason: 'max_hops_reached',
            from: 'system',
            message: warn.text,
            all_done: false,
          });
        }
        continue;
      }

      if (!Array.isArray(targetWorker.pending_queue)) targetWorker.pending_queue = [];
      targetWorker.pending_queue.push({
        seq: msg.seq,
        from: msg.from,
        text: msg.text,
        ts: msg.ts,
      });

      if (targetWorker.status !== 'working') {
        wakeWorker(boardId, target).catch(() => {});
      }
    }
  }

  st.meta.processed_seq = st.processedSeq;
  saveBoardMeta(LOG_DIR, st.meta);
  return newMsgs;
}

function onBoardJobFinished(job) {
  const boardId = job.spec.boardId;
  const workerName = job.spec.workerName;
  if (!boardId || !workerName) return;
  const st = getBoardState(boardId);
  if (!st) return;
  const worker = st.meta.workers?.[workerName];
  if (!worker) return;

  if (job.sessionId) worker.session_id = job.sessionId;
  worker.last_active_at = Date.now();
  // A monitor check (especially [no-action]) must not make the board look
  // active, otherwise its own silence threshold would keep being pushed out.
  if (workerName !== 'monitor') st.meta.last_activity_at = Date.now();

  // First flush any CLI messages posted by this worker during its turn.
  processNewBoardMessages(boardId);

  const turnMsgs = readBoardMessages(LOG_DIR, boardId, { sinceSeq: job.spec.boardStartSeq || 0 })
    .filter((m) => m.from === workerName);

  // Fallback auto-post if the worker did not explicitly call `board post` during this turn.
  if (turnMsgs.length === 0) {
    const rawText = (job.text || '').trim();
    if (workerName === 'monitor') {
      if (rawText && !/\[no-action\]/i.test(rawText)) {
        appendBoardMessage(LOG_DIR, boardId, {
          from: 'monitor',
          kind: 'monitor',
          text: rawText.slice(-1200),
          jobId: job.id,
        });
        processNewBoardMessages(boardId);
      }
    } else if (job.state === 'error') {
      appendBoardMessage(LOG_DIR, boardId, {
        from: workerName,
        kind: 'system',
        text: `@coordinator worker failed: ${(job.error || rawText || 'unknown error').slice(-600)}`,
        jobId: job.id,
      });
      processNewBoardMessages(boardId);
    } else if (rawText) {
      const compact = rawText.length > 1400 ? `[...]\n${rawText.slice(-1400)}` : rawText;
      appendBoardMessage(LOG_DIR, boardId, {
        from: workerName,
        kind: hasDoneTag(compact) ? 'done' : 'message',
        text: compact,
        jobId: job.id,
      });
      processNewBoardMessages(boardId);
    }
  }

  // Re-check whether this worker posted [done] in this turn.
  const allTurnMsgs = readBoardMessages(LOG_DIR, boardId, { sinceSeq: job.spec.boardStartSeq || 0 })
    .filter((m) => m.from === workerName);
  const finishedWithDone = worker.posted_done || allTurnMsgs.some((m) => hasDoneTag(m.text));

  if (workerName === 'monitor') {
    worker.status = 'waiting';
    if (st.meta.monitor) {
      const active = st.meta.status === 'active' && !checkAllWorkersDone(st.meta);
      st.meta.monitor.state = active ? 'watching' : 'stopped';
    }
    saveBoardMeta(LOG_DIR, st.meta);
    return;
  }

  if (worker.status === 'retired') {
    worker.pending_queue = [];
    worker.posted_done = false;
    saveBoardMeta(LOG_DIR, st.meta);
  } else {
    if (job.state === 'error') {
      worker.status = 'error';
    } else if (job.state === 'cancelled') {
      worker.status = 'waiting';
    } else if (finishedWithDone) {
      worker.status = 'done';
    } else {
      worker.status = 'waiting';
    }
    worker.posted_done = false;
    saveBoardMeta(LOG_DIR, st.meta);

    // If messages arrived while this worker was working, wake it immediately.
    if (st.meta.status === 'active' && worker.status !== 'error' && worker.pending_queue?.length > 0) {
      wakeWorker(boardId, workerName).catch(() => {});
      return;
    }
  }

  // If all non-monitor workers are done, stop monitor and wake coordinator.
  // A closed/cancelled board must not emit an all_done wakeup.
  if (st.meta.status === 'active' && checkAllWorkersDone(st.meta)) {
    if (st.meta.monitor) st.meta.monitor.state = 'stopped';
    saveBoardMeta(LOG_DIR, st.meta);
    stopBoardTimers(st);
    const lastSeq = getLastSeq(LOG_DIR, boardId);
    writeWakeupSignal(LOG_DIR, boardId, {
      seq: lastSeq,
      reason: 'all_done',
      from: workerName,
      message: `All ${nonMonitorWorkers(st.meta).length} worker(s) completed with [done].`,
      all_done: true,
    });
  }
}

function loadHistoryJobs(limit = 30) {
  try {
    if (!existsSync(LOG_DIR)) return;
    const files = readdirSync(LOG_DIR)
      .filter((f) => f.endsWith('.done.json'))
      .map((f) => {
        const full = join(LOG_DIR, f);
        try { return { full, mtimeMs: statSync(full).mtimeMs }; } catch { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.mtimeMs - a.mtimeMs)
      .slice(0, limit);

    for (const { full, mtimeMs } of files) {
      try {
        const data = JSON.parse(readFileSync(full, 'utf8'));
        if (!data?.job_id || jobs.has(data.job_id)) continue;
        const durationMs = typeof data.duration_ms === 'number' ? data.duration_ms : 0;
        const finishedAt = mtimeMs;
        const startedAt = Math.max(0, finishedAt - durationMs);
        jobs.set(data.job_id, {
          id: data.job_id,
          state: data.state || 'done',
          restored: true,
          startedAt,
          lastEventAt: finishedAt,
          finishedAt,
          spec: {
            prompt: '',
            cwd: data.cwd || DEFAULT_CWD,
            model: data.model && data.model !== 'opencode-default' ? data.model : undefined,
            title: data.title,
            worktree: data.worktree,
            workerProxy: data.worker_proxy || 'direct',
          },
          sessionId: data.session_id || null,
          text: data.output || '',
          parts: [],
          filesModified: new Set(Array.isArray(data.files_modified) ? data.files_modified : []),
          steps: data.steps || 0,
          toolCalls: data.tool_calls || 0,
          cost: data.cost_usd || 0,
          tokens: data.tokens || { input: 0, output: 0, reasoning: 0 },
          exitCode: data.exit_code ?? null,
          error: data.error || null,
          gitSummary: data.git_summary || null,
          child: null,
          logFile: data.log_file || null,
          doneFile: data.done_file || full,
        });
      } catch { /* ignore malformed history file */ }
    }
  } catch { /* ignore */ }
}

function newJob(spec) {
  const id = 'job_' + randomUUID().slice(0, 8);
  const now = Date.now();
  const job = {
    id,
    state: 'running',           // running | done | error | cancelled
    startedAt: now,
    lastEventAt: now,
    finishedAt: null,
    spec,
    sessionId: spec.sessionId ?? null,
    text: '',
    parts: [],                  // compact event trail
    filesModified: new Set(),   // unique files touched by write/edit/patch
    steps: 0,
    toolCalls: 0,
    cost: 0,
    tokens: { input: 0, output: 0, reasoning: 0 },
    exitCode: null,
    error: null,
    gitSummary: null,
    child: null,
    logFile: null,
    doneFile: null,
  };
  jobs.set(id, job);
  return job;
}

function writeDoneFile(job) {
  if (!job?.doneFile) return;
  try {
    ensureLogDir();
    const payload = JSON.stringify({ ok: job.state === 'done', ...summarize(job) }, null, 2);
    const tmp = `${job.doneFile}.tmp`;
    writeFileSync(tmp, payload, 'utf8');
    try {
      renameSync(tmp, job.doneFile);
    } catch {
      writeFileSync(job.doneFile, payload, 'utf8');
    }
  } catch { /* ignore */ }
}

function relPath(p, cwd) {
  if (typeof p !== 'string' || !p) return '';
  if (!cwd) return p;
  const normP = p.replace(/\\/g, '/');
  const normCwd = cwd.replace(/\\/g, '/').replace(/\/+$/, '');
  if (normP.toLowerCase().startsWith(normCwd.toLowerCase() + '/')) {
    return normP.slice(normCwd.length + 1);
  }
  return p;
}

function formatToolTarget(name, input, cwd) {
  if (!input || typeof input !== 'object') return '';
  const file = input.path || input.filePath || input.file;
  const cmd = input.command || input.cmd;
  const pattern = input.pattern || input.query;
  const parts = [];
  if (pattern) parts.push(JSON.stringify(String(pattern).slice(0, 48)));
  if (file) parts.push(relPath(String(file), cwd));
  if (cmd) parts.push(String(cmd).replace(/\s+/g, ' ').trim().slice(0, 80));
  return parts.join(' ');
}

function captureGitSummary(cwd) {
  if (!cwd || !existsSync(cwd)) return null;
  const runGit = (args) => {
    try {
      return execFileSync('git', args, {
        cwd,
        encoding: 'utf8',
        timeout: 2500,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
    } catch {
      return null;
    }
  };
  const branch = runGit(['rev-parse', '--abbrev-ref', 'HEAD']);
  if (!branch) return null;
  const status = runGit(['status', '--short']) || '';
  const diffStat = runGit(['diff', '--stat']) || '';
  return {
    branch,
    clean: !status,
    ...(status ? { status: status.slice(0, 2000) } : {}),
    ...(diffStat ? { diff_stat: diffStat.slice(0, 2000) } : {}),
  };
}

function summarize(job, opts = {}) {
  const now = Date.now();
  const out = {
    job_id: job.id,
    state: job.state,
    session_id: job.sessionId,
    ...(job.spec.title ? { title: job.spec.title } : {}),
    ...(job.spec.worktree ? { worktree: job.spec.worktree } : {}),
    ...(job.spec.boardId ? { board_id: job.spec.boardId } : {}),
    ...(job.spec.workerName ? { worker_name: job.spec.workerName } : {}),
    model: job.spec.model || 'opencode-default',
    worker_proxy: job.spec.workerProxy || 'inherit',
    cwd: job.spec.cwd,
    duration_ms: (job.finishedAt ?? now) - job.startedAt,
    idle_ms: job.state === 'running' ? now - job.lastEventAt : 0,
    steps: job.steps,
    tool_calls: job.toolCalls,
    cost_usd: Number(job.cost.toFixed(4)),
    tokens: job.tokens,
    exit_code: job.exitCode,
    log_file: job.logFile,
    done_file: job.doneFile,
    wait_cmd: `node "${SCRIPT_PATH}" wait ${job.id}`,
  };
  if (job.error) out.error = job.error;
  if (job.gitSummary) out.git_summary = job.gitSummary;
  if (job.filesModified.size > 0) {
    out.files_modified = [...job.filesModified].slice(-25);
  }
  const recentTools = job.parts.filter((x) => x.t === 'tool').slice(-6);
  if (recentTools.length > 0) {
    out.recent_actions = recentTools.map((x) =>
      `${x.name}${x.target ? ' ' + x.target : ''}${x.state && x.state !== 'completed' ? ` [${x.state}]` : ''}${x.err ? ` (${x.err})` : ''}`
    );
  }

  const text = job.text.trim();
  out.output_chars = text.length;

  const mode = opts.outputMode || 'tail';
  if (text && mode !== 'none') {
    if (typeof opts.outputOffset === 'number' && opts.outputOffset >= 0) {
      const slice = text.slice(opts.outputOffset);
      const limit = opts.maxChars ?? MAX_RETURN_CHARS;
      out.output = slice.length > limit
        ? slice.slice(-limit)
        : slice;
      out.output_offset = opts.outputOffset;
    } else {
      const defaultLimit = mode === 'brief' ? 800 : MAX_RETURN_CHARS;
      const limit = opts.maxChars ?? defaultLimit;
      if (text.length > limit) {
        out.output = `[... ${text.length - limit} earlier chars truncated]\n\n` + text.slice(-limit);
      } else {
        out.output = text;
      }
    }
  }
  if (opts.trail) out.trail = job.parts.slice(-30);
  return out;
}

function startJob({ prompt, cwd, agent, model, sessionId, worktree, title, auto, env, workerProxy, boardId, workerName, boardStartSeq }) {
  const opencodeArgs = ['run', '--format', 'json', '--archived'];
  if (OPENCODE_ATTACH) opencodeArgs.push('--attach', OPENCODE_ATTACH);
  if (auto !== false) opencodeArgs.push('--auto');
  if (sessionId) opencodeArgs.push('--session', sessionId);
  if (agent) opencodeArgs.push('--agent', agent);
  if (model) opencodeArgs.push('--model', model);
  if (worktree && !sessionId) opencodeArgs.push('--worktree', worktree === true ? '' : worktree);
  if (title) opencodeArgs.push('--title', title);
  opencodeArgs.push('--', prompt);

  const spawnSpec = buildSpawnSpec(opencodeArgs, cwd);
  const spec = {
    prompt, cwd, agent, model, sessionId, worktree, title,
    boardId: boardId || undefined,
    workerName: workerName || undefined,
    boardStartSeq: typeof boardStartSeq === 'number' ? boardStartSeq : undefined,
    cli: spawnSpec.cmd, runtime: RUNTIME, remoteCwd: spawnSpec.remoteCwd, workerProxy,
  };
  const job = newJob(spec);

  const dir = ensureLogDir();
  job.logFile = join(dir, `${job.id}.jsonl`);
  job.doneFile = join(dir, `${job.id}.done.json`);

  const child = spawn(spawnSpec.cmd, spawnSpec.args, {
    ...(spawnSpec.spawnCwd ? { cwd: spawnSpec.spawnCwd } : {}),
    env: env || process.env,
    windowsHide: true,
    shell: false,
    // OpenCode reads the prompt from stdin when it is not a TTY; a piped stdin
    // would make the CLI wait for EOF forever, so detach it.
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  job.child = child;

  let buf = '';
  const handleLine = (line) => {
    if (!line.trim()) return;
    try { appendFileSync(job.logFile, line + '\n'); } catch { /* ignore */ }
    let ev;
    try { ev = JSON.parse(line); } catch { return; }
    job.lastEventAt = Date.now();
    if (ev.sessionID) job.sessionId = ev.sessionID;
    const p = ev.part || {};
    if (ev.type === 'text' && typeof p.text === 'string') {
      job.text += (job.text && !job.text.endsWith('\n') ? '\n' : '') + p.text;
    } else if (ev.type === 'tool_use' || ev.type === 'tool') {
      job.toolCalls += 1;
      const name = p.tool || p.name || 'tool';
      const input = p.state?.input;
      const target = formatToolTarget(name, input, cwd);
      const status = p.state?.status;
      const err = status === 'error' && p.state?.error ? String(p.state.error).slice(0, 120) : undefined;
      if (/^(write|edit|patch|apply_patch|multiedit)$/i.test(name)) {
        const f = input?.path || input?.filePath || input?.file;
        if (f) job.filesModified.add(relPath(String(f), cwd));
      }
      job.parts.push({ t: 'tool', name, ...(target ? { target } : {}), state: status, ...(err ? { err } : {}) });
    } else if (ev.type === 'step_finish') {
      job.steps += 1;
      const c = p.cost ?? 0;
      job.cost += typeof c === 'number' ? c : 0;
      const tk = p.tokens || {};
      job.tokens.input += tk.input ?? 0;
      job.tokens.output += tk.output ?? 0;
      job.tokens.reasoning += tk.reasoning ?? 0;
      job.parts.push({ t: 'step', reason: p.reason });
    } else if (ev.type === 'error') {
      job.error = p.error?.message || ev.error?.message || 'unknown error';
    }
    if (job.parts.length > 200) job.parts = job.parts.slice(-100);
  };

  child.stdout?.setEncoding('utf8');
  child.stdout?.on('data', (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      handleLine(buf.slice(0, i));
      buf = buf.slice(i + 1);
    }
  });

  let stderr = '';
  child.stderr?.setEncoding('utf8');
  child.stderr?.on('data', (chunk) => {
    stderr += chunk;
    if (stderr.length > 8000) stderr = stderr.slice(-8000);
  });

  const finish = (code, err) => {
    if (job.state !== 'running') return;
    if (buf.trim()) handleLine(buf);
    job.exitCode = code;
    job.finishedAt = Date.now();
    if (err) job.error = job.error || err;
    job.state = err ? 'error' : (code === 0 ? 'done' : 'error');
    if (job.state === 'error' && !job.error && stderr.trim()) {
      job.error = stderr.trim().slice(-2000);
    }
    job.gitSummary = captureGitSummary(job.spec.cwd);
    writeDoneFile(job);
    if (job.spec.boardId && job.spec.workerName) {
      try { onBoardJobFinished(job); } catch { /* ignore */ }
    }
  };

  child.on('error', (e) => finish(null, `spawn failed: ${e.message}`));
  child.on('close', (code) => finish(code, null));

  return job;
}

function killJob(job) {
  if (job.state !== 'running') return false;
  job.state = 'cancelled';
  job.finishedAt = Date.now();
  const pid = job.child?.pid;
  if (pid && process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true });
  } else if (pid) {
    try { process.kill(-pid, 'SIGKILL'); } catch { try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ } }
  }
  writeDoneFile(job);
  if (job.spec.boardId && job.spec.workerName) {
    try { onBoardJobFinished(job); } catch { /* ignore */ }
  }
  return true;
}

function waitFor(job, timeoutMs) {
  return new Promise((resolve) => {
    if (job.state !== 'running') return resolve(job);
    const done = () => { clearTimeout(timer); resolve(job); };
    const timer = setTimeout(() => {
      // leave it running; caller can poll with task_status
      resolve(job);
    }, timeoutMs);
    job.child?.once('close', done);
    job.child?.once('error', done);
  });
}

function listAvailableModels(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedModels.list.length > 0 && now - cachedModels.at < 300_000) {
    return Promise.resolve(cachedModels.list);
  }
  const found = new Set();
  if (activeModel) found.add(activeModel);
  if (process.env.AGY_BRIDGE_MODEL) found.add(process.env.AGY_BRIDGE_MODEL);
  let spec;
  try {
    spec = buildSpawnSpec(['models'], DEFAULT_CWD);
  } catch {
    return Promise.resolve([...found]);
  }
  return new Promise((resolveList) => {
    execFile(spec.cmd, spec.args, {
      ...(spec.spawnCwd ? { cwd: spec.spawnCwd } : {}),
      encoding: 'utf8',
      timeout: 12_000,
      windowsHide: true,
    }, (_err, stdout) => {
      if (stdout) {
        for (const raw of stdout.split(/\r?\n/)) {
          const line = raw.trim();
          if (/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._:#-]+$/.test(line)) {
            found.add(line);
          }
        }
      }
      const list = [...found].sort((a, b) => a.localeCompare(b));
      cachedModels = { at: Date.now(), list };
      resolveList(list);
    });
  });
}

  // ---------------------------------------------------------------- tools

const TOOLS = [
  {
    name: 'delegate_task',
    description:
      'Delegate a coding task to an OpenCode worker running in a real repo. ' +
      'Use for implementation, refactors, test runs, or multi-file edits. ' +
      'Returns the worker\'s final answer, tool-call count, cost, git_summary, session id, done_file, and wait_cmd. ' +
      'Prefer mode=background for anything that may exceed ~2 minutes, then run wait_cmd (which also accepts multiple job_ids to wait for parallel workers at once) in a background shell command for zero-polling reactive wakeup (or poll task_status).',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Full, self-contained instruction for the worker. Include repo-relative paths, acceptance criteria, and the exact commands it may run.' },
        cwd: { type: 'string', description: 'Absolute path of the active workspace / target repository. Always pass the current workspace path.' },
        agent: { type: 'string', description: 'OpenCode agent name (e.g. "build", "plan"). Omit for the default agent.' },
        model: { type: 'string', description: 'Model as provider/model or provider/model#variant. Omit to use OpenCode defaults.' },
        session_id: { type: 'string', description: 'Continue an existing OpenCode session so context is preserved across delegations.' },
        worktree: { type: 'boolean', description: 'Run in a fresh git worktree (isolates parallel workers).' },
        title: { type: 'string', description: 'Session title, useful for finding the run later.' },
        board_id: { type: 'string', description: 'Optional shared Warband board_id to join for multi-agent collaboration.' },
        worker_name: { type: 'string', description: 'Roster name on the board (e.g. "backend", "frontend", "verifier"). Required when board_id is set.' },
        role: { type: 'string', description: 'Human-readable role title shown on the board (e.g. "Backend Engineer").' },
        mode: { type: 'string', enum: ['sync', 'background'], description: 'sync waits for completion (may hit MCP tool timeout); background returns a job_id immediately.' },
        timeout_seconds: { type: 'integer', description: 'Sync only: how long to wait before returning a running job (default 900, max 1800).' }
      },
      required: ['prompt', 'cwd']
    }
  },
  {
    name: 'task_status',
    description:
      'Check a delegated OpenCode job. Returns a compact progress briefing (state, steps, idle_ms, files_modified, recent_actions, cost) plus output. ' +
      'While running, defaults to output_mode="brief" (last 800 chars) to save tokens; once finished, defaults to "tail" (up to max chars).',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id returned by delegate_task.' },
        include_trail: { type: 'boolean', description: 'Include the last 30 events (tool calls with targets, step boundaries).' },
        output_mode: { type: 'string', enum: ['brief', 'tail', 'none'], description: 'brief=last 800 chars (default while running); tail=up to max_chars from end (default when done); none=briefing only.' },
        output_offset: { type: 'integer', description: 'Return only output characters starting from this offset (use previous output_chars for incremental polling).' },
        max_chars: { type: 'integer', description: 'Override max output characters returned.' }
      },
      required: ['job_id']
    }
  },
  {
    name: 'task_cancel',
    description: 'Cancel a running delegated job and kill its process tree.',
    inputSchema: {
      type: 'object',
      properties: { job_id: { type: 'string' } },
      required: ['job_id']
    }
  },
  {
    name: 'task_steer',
    description:
      'Steer a running or finished OpenCode job by cancelling it (if still running) and immediately resuming its session_id with a new instruction.',
    inputSchema: {
      type: 'object',
      properties: {
        job_id: { type: 'string', description: 'Job id to steer.' },
        instruction: { type: 'string', description: 'Correction or follow-up instruction for the worker.' },
        mode: { type: 'string', enum: ['background', 'sync'], description: 'Defaults to background.' },
      },
      required: ['job_id', 'instruction'],
    },
  },
  {
    name: 'clear_history',
    description: 'Internal app-only tool to clear finished/restored jobs from the in-memory panel list.',
    inputSchema: { type: 'object', properties: {} },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'list_models',
    description: 'Internal app-only tool returning available OpenCode models and the currently selected default model.',
    inputSchema: {
      type: 'object',
      properties: {
        refresh: { type: 'boolean', description: 'Force re-querying `opencode models`.' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'set_model',
    description: 'Internal app-only tool to switch the default OpenCode model used by subsequent delegated tasks.',
    inputSchema: {
      type: 'object',
      properties: {
        model: { type: 'string', description: 'Model as provider/model, or empty string to use OpenCode default.' },
      },
      required: ['model'],
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'check_update',
    description: 'Internal app-only tool that checks GitHub Releases for a newer plugin version (cached 6h, silent on offline).',
    inputSchema: {
      type: 'object',
      properties: {
        force: { type: 'boolean', description: 'Bypass the 6-hour cache.' },
      },
    },
    _meta: { ui: { visibility: ['app'] } },
  },
  {
    name: 'list_jobs',
    description: 'List delegated jobs from this bridge session with their state.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'bridge_info',
    description: 'Report bridge configuration: resolved OpenCode CLI, default cwd, log dir, and environment.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'board_create',
    description:
      'Create a shared Warband collaboration board for multi-agent work with a persistent message board (board.jsonl), @mention peer-to-peer auto-wakeup, and optional silent-threshold stall monitor. ' +
      'Returns board_id and wait_cmd (`node <bridge> wait --board <board_id>`) for zero-polling coordinator wakeup.',
    inputSchema: {
      type: 'object',
      properties: {
        title: { type: 'string', description: 'Short board title displayed in the Warband panel.' },
        goal: { type: 'string', description: 'Overall goal and acceptance criteria for the team.' },
        cwd: { type: 'string', description: 'Absolute path of the workspace repository.' },
        board_id: { type: 'string', description: 'Optional custom board_id (auto-generated if omitted).' },
        max_hops: { type: 'integer', description: 'Max peer-to-peer auto-wakeup hops before pausing and waking @coordinator (default 12).' },
        monitor_enabled: { type: 'boolean', description: 'Enable bridge-managed silent-threshold stall monitor worker (default true).' },
        monitor_model: { type: 'string', description: 'Fast/cheap model for the monitor worker (e.g. provider/model). Defaults to active bridge model.' },
        monitor_idle_sec: { type: 'integer', description: 'Seconds of board silence before monitor runs a stall check (default 180).' },
        monitor_max_checks: { type: 'integer', description: 'Max stall-monitor checks before it escalates once and stops (default 5).' },
      },
      required: ['title', 'cwd'],
    },
  },
  {
    name: 'board_post',
    description:
      'Post a message to a shared Warband board. Mentioning @<worker_name> automatically wakes that worker (resuming its session_id) or queues the message if it is currently working.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Target board_id (defaults to the active board).' },
        message: { type: 'string', description: 'Message text. Use @name to mention workers and #seq to reference prior messages.' },
        from: { type: 'string', description: 'Sender name (defaults to "coordinator").' },
        kind: { type: 'string', enum: ['message', 'brief', 'done', 'system'], description: 'Message category.' },
      },
      required: ['message'],
    },
  },
  {
    name: 'board_read',
    description: 'Read a Warband board\'s metadata, worker roster states, and messages.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Target board_id (defaults to the active board).' },
        since_seq: { type: 'integer', description: 'Return only messages with seq > since_seq.' },
        limit: { type: 'integer', description: 'Maximum number of recent messages to return (default 50).' },
      },
    },
  },
  {
    name: 'board_close',
    description: 'Mark a Warband board as done or cancelled and stop its watcher and monitor timer.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Target board_id (defaults to the active board).' },
        status: { type: 'string', enum: ['done', 'cancelled'], description: 'Final board status (default "done").' },
        summary: { type: 'string', description: 'Optional closing summary posted to the board.' },
      },
    },
  },
  {
    name: 'board_retire',
    description: 'Retire (or unretire) a worker on a Warband board so @mentions to it no longer wake it, count toward max_hops, or trigger max_hops alerts.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Target board_id (defaults to the active board).' },
        worker_name: { type: 'string', description: 'Roster name of the worker to retire or unretire.' },
        retire: { type: 'boolean', description: 'True to retire (default), false to unretire back to waiting.' },
        reason: { type: 'string', description: 'Optional short reason posted to the board.' },
      },
      required: ['worker_name'],
    },
  },
  {
    name: 'open_panel',
    title: 'OpenCode Warband',
    description: 'Open the OpenCode Warband dashboard in the side pane. Pass board_id to bind the side pane directly to a specific collaboration board.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Optional board_id to bind and focus in the side pane.' },
      },
    },
    _meta: {
      ui: { resourceUri: PANEL_URI },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'aux_pane', title: 'OpenCode Warband' },
          { type: 'global', title: 'OpenCode Warband' },
        ],
      },
    },
  },
  {
    name: 'panel_snapshot',
    description: 'Internal app-only tool returning live board, worker roster, and timeline snapshots for the OpenCode Warband panel.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string', description: 'Board ID to inspect (defaults to active board).' },
        output_chars: { type: 'integer', description: 'Max tail output chars per worker.' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
  {
    name: 'panel_post',
    description: 'Internal app-only tool allowing the user to post directly to the active board from the Warband side pane.',
    inputSchema: {
      type: 'object',
      properties: {
        board_id: { type: 'string' },
        message: { type: 'string' },
        from: { type: 'string' },
      },
      required: ['board_id', 'message'],
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  },
];

function summarizeBoardWorker(w, maxOutputChars = 1600) {
  const j = w.current_job_id ? jobs.get(w.current_job_id) : null;
  const sum = j ? summarize(j, { outputMode: 'tail', maxChars: maxOutputChars }) : null;
  return {
    name: w.name,
    role: w.role || w.name,
    model: w.model || sum?.model || 'opencode-default',
    agent: w.agent || '',
    worktree: !!w.worktree,
    cwd: w.cwd || sum?.cwd || DEFAULT_CWD,
    session_id: w.session_id || sum?.session_id || null,
    status: w.status || 'idle',
    hops: w.hops || 0,
    pending_count: Array.isArray(w.pending_queue) ? w.pending_queue.length : 0,
    current_job_id: w.current_job_id || null,
    job_count: Array.isArray(w.job_ids) ? w.job_ids.length : 0,
    last_active_at: w.last_active_at || 0,
    last_seq: w.last_seq || 0,
    duration_ms: sum?.duration_ms ?? 0,
    idle_ms: sum?.idle_ms ?? (w.last_active_at ? Math.max(0, Date.now() - w.last_active_at) : 0),
    steps: sum?.steps ?? 0,
    tool_calls: sum?.tool_calls ?? 0,
    cost_usd: sum?.cost_usd ?? 0,
    exit_code: sum?.exit_code ?? null,
    recent_actions: sum?.recent_actions || [],
    files_modified: sum?.files_modified || [],
    git_summary: sum?.git_summary || null,
    error: sum?.error || null,
    output: sum?.output || '',
    output_chars: sum?.output_chars || 0,
  };
}

function buildPanelSnapshot(maxOutputChars = 2000, requestedBoardId = null) {
  const list = [...jobs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((j) => summarize(j, { outputMode: 'tail', maxChars: maxOutputChars }));

  const boardMetas = listBoardsOnDisk(LOG_DIR, 30);
  const boardSummaries = boardMetas.map((m) => {
    const st = getBoardState(m.board_id);
    const live = st?.meta || m;
    const workers = Object.values(live.workers || {});
    return {
      board_id: live.board_id,
      title: live.title,
      status: live.status,
      cwd: live.cwd,
      updated_at: live.updated_at,
      worker_count: workers.filter((w) => w.name !== 'monitor').length,
      working_count: workers.filter((w) => w.status === 'working').length,
      message_count: getLastSeq(LOG_DIR, live.board_id),
    };
  });

  const targetId = (requestedBoardId && getBoardState(requestedBoardId))
    ? requestedBoardId
    : (activeBoardId && getBoardState(activeBoardId) ? activeBoardId : boardSummaries[0]?.board_id || null);

  let boardView = null;
  if (targetId) {
    const st = getBoardState(targetId);
    if (st) {
      const m = st.meta;
      const workers = Object.values(m.workers || {})
        .sort((a, b) => {
          if (a.name === 'monitor') return 1;
          if (b.name === 'monitor') return -1;
          return a.name.localeCompare(b.name);
        })
        .map((w) => summarizeBoardWorker(w, maxOutputChars));
      const nonMon = workers.filter((w) => w.name !== 'monitor');
      const messages = readBoardMessages(LOG_DIR, targetId, { limit: 120 });
      boardView = {
        board_id: m.board_id,
        title: m.title,
        goal: m.goal,
        cwd: m.cwd,
        status: m.status,
        created_at: m.created_at,
        updated_at: m.updated_at,
        last_activity_at: m.last_activity_at,
        max_hops: m.max_hops,
        total_hops: m.total_hops || 0,
        monitor: m.monitor || { enabled: false, state: 'disabled' },
        counts: {
          total: nonMon.length,
          working: nonMon.filter((w) => w.status === 'working').length,
          waiting: nonMon.filter((w) => w.status === 'waiting' || w.status === 'idle').length,
          done: nonMon.filter((w) => w.status === 'done').length,
          error: nonMon.filter((w) => w.status === 'error').length,
        },
        workers,
        messages,
      };
    }
  }

  return {
    ok: true,
    updated_at: new Date().toISOString(),
    bridge: {
      version: VERSION,
      default_model: activeModel || 'opencode-default',
      default_cwd: DEFAULT_CWD,
      worker_proxy: WORKER_PROXY_POLICY,
    },
    active_board_id: targetId,
    boards: boardSummaries,
    board: boardView,
    counts: {
      total: list.length,
      running: list.filter((j) => j.state === 'running').length,
      done: list.filter((j) => j.state === 'done').length,
      error: list.filter((j) => j.state === 'error').length,
      cancelled: list.filter((j) => j.state === 'cancelled').length,
    },
    jobs: list,
  };
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'delegate_task': {
      const rawPrompt = String(args.prompt || '').trim();
      if (!rawPrompt) throw new Error('prompt is required');
      const cwd = args.cwd || DEFAULT_CWD;
      if (RUNTIME === 'local' && !existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
      const { env, used } = await workerEnv();
      const agent = args.agent || process.env.AGY_BRIDGE_AGENT || undefined;
      const model = args.model || activeModel || undefined;

      let finalPrompt = rawPrompt;
      let finalEnv = env;
      let boardId = args.board_id ? String(args.board_id).trim() : undefined;
      let workerName = args.worker_name ? normalizeWorkerName(args.worker_name) : undefined;
      let boardStartSeq;

      if (boardId) {
        const st = getBoardState(boardId);
        if (!st) throw new Error(`unknown board: ${boardId}`);
        if (st.meta.status !== 'active') {
          throw new Error(`board is not active: ${boardId} (status=${st.meta.status})`);
        }
        if (!workerName) throw new Error('worker_name is required when board_id is provided');
        if (RESERVED_NAMES.has(workerName)) {
          throw new Error(`worker_name "${workerName}" is reserved`);
        }
        activeBoardId = boardId;
        ensureBoardWatcher(boardId);

        const existing = st.meta.workers[workerName];
        const now = Date.now();
        st.meta.workers[workerName] = {
          name: workerName,
          role: String(args.role || args.title || existing?.role || workerName).trim(),
          model: model || existing?.model || '',
          agent: agent || existing?.agent || '',
          worktree: args.worktree !== undefined ? !!args.worktree : !!existing?.worktree,
          cwd,
          session_id: args.session_id || existing?.session_id || null,
          current_job_id: existing?.current_job_id || null,
          job_ids: Array.isArray(existing?.job_ids) ? existing.job_ids : [],
          status: 'working',
          hops: existing?.hops || 0,
          pending_queue: Array.isArray(existing?.pending_queue) ? existing.pending_queue : [],
          last_active_at: now,
          last_seq: existing?.last_seq || 0,
          posted_done: false,
        };
        st.meta.last_activity_at = now;
        if (st.meta.monitor?.enabled && st.meta.monitor.state === 'stopped') {
          st.meta.monitor.state = 'watching';
        }
        saveBoardMeta(LOG_DIR, st.meta);

        // Post initial brief to the board (skipping self-wakeup since we launch immediately).
        const briefSummary = rawPrompt.length > 500 ? `${rawPrompt.slice(0, 500)}...` : rawPrompt;
        const briefMsg = appendBoardMessage(LOG_DIR, boardId, {
          from: 'coordinator',
          kind: 'brief',
          text: `@${workerName} ${args.title ? `[${args.title}] ` : ''}${briefSummary}`,
        });
        processNewBoardMessages(boardId, { skipRoutingSeqs: new Set([briefMsg.seq]) });
        boardStartSeq = briefMsg.seq;

        finalPrompt = `${buildWorkerProtocolPrefix(st.meta, workerName)}\n\n${rawPrompt}`;
        finalEnv = boardWorkerEnv(env, boardId, workerName);
      }

      const job = startJob({
        prompt: finalPrompt,
        cwd,
        agent,
        model,
        sessionId: args.session_id || (boardId && workerName ? getBoardState(boardId)?.meta?.workers?.[workerName]?.session_id : undefined),
        worktree: args.worktree,
        title: args.title || (workerName ? `${workerName}` : undefined),
        auto: true,
        env: finalEnv,
        workerProxy: used,
        boardId,
        workerName,
        boardStartSeq,
      });

      if (boardId && workerName) {
        const st = getBoardState(boardId);
        if (st?.meta?.workers?.[workerName]) {
          st.meta.workers[workerName].current_job_id = job.id;
          st.meta.workers[workerName].job_ids.push(job.id);
          saveBoardMeta(LOG_DIR, st.meta);
        }
      }

      if ((args.mode || 'sync') === 'background') {
        return {
          ok: true,
          ...summarize(job, { maxChars: 2000 }),
          ...(boardId ? { board_wait_cmd: `node "${SCRIPT_PATH}" wait --board ${boardId}` } : {}),
        };
      }
      const waitMs = Math.min(Number(args.timeout_seconds || 900) * 1000, 1_800_000) || SYNC_TIMEOUT_MS;
      await waitFor(job, waitMs);
      return { ok: job.state === 'done', ...summarize(job) };
    }
    case 'task_status': {
      const job = jobs.get(args.job_id);
      if (!job) throw new Error(`unknown job: ${args.job_id}`);
      const defaultMode = job.state === 'running' ? 'brief' : 'tail';
      const maxChars = typeof args.max_chars === 'number' && args.max_chars > 0 ? args.max_chars : undefined;
      const outputOffset = typeof args.output_offset === 'number' && args.output_offset >= 0 ? args.output_offset : undefined;
      return {
        ok: true,
        ...summarize(job, {
          trail: !!args.include_trail,
          outputMode: args.output_mode || defaultMode,
          outputOffset,
          maxChars,
        }),
      };
    }
    case 'task_cancel': {
      const job = jobs.get(args.job_id);
      if (!job) throw new Error(`unknown job: ${args.job_id}`);
      const killed = killJob(job);
      return { ok: true, cancelled: killed, job_id: job.id, state: job.state };
    }
    case 'task_steer': {
      const prev = jobs.get(args.job_id);
      if (!prev) throw new Error(`unknown job: ${args.job_id}`);
      const instruction = String(args.instruction || '').trim();
      if (!instruction) throw new Error('instruction is required');
      if (prev.state === 'running') killJob(prev);
      const { env, used } = await workerEnv();
      const boardId = prev.spec.boardId;
      const workerName = prev.spec.workerName;
      let boardStartSeq;
      let finalEnv = env;
      if (boardId && workerName) {
        const st = getBoardState(boardId);
        if (st?.meta?.workers?.[workerName]) {
          st.meta.workers[workerName].status = 'working';
          st.meta.workers[workerName].last_active_at = Date.now();
          saveBoardMeta(LOG_DIR, st.meta);
          const steerMsg = appendBoardMessage(LOG_DIR, boardId, {
            from: 'coordinator',
            kind: 'message',
            text: `@${workerName} [steer] ${instruction}`,
          });
          processNewBoardMessages(boardId, { skipRoutingSeqs: new Set([steerMsg.seq]) });
          boardStartSeq = steerMsg.seq;
          finalEnv = boardWorkerEnv(env, boardId, workerName);
        }
      }
      const next = startJob({
        prompt: instruction,
        cwd: prev.spec.cwd || DEFAULT_CWD,
        agent: prev.spec.agent || process.env.AGY_BRIDGE_AGENT || undefined,
        model: prev.spec.model || activeModel || undefined,
        sessionId: prev.sessionId || prev.spec.sessionId || undefined,
        worktree: prev.spec.worktree,
        title: prev.spec.title ? `${prev.spec.title} (steered)` : `steered ${prev.id}`,
        auto: true,
        env: finalEnv,
        workerProxy: used,
        boardId,
        workerName,
        boardStartSeq,
      });
      if (boardId && workerName) {
        const st = getBoardState(boardId);
        if (st?.meta?.workers?.[workerName]) {
          st.meta.workers[workerName].current_job_id = next.id;
          st.meta.workers[workerName].job_ids.push(next.id);
          saveBoardMeta(LOG_DIR, st.meta);
        }
      }
      if ((args.mode || 'background') === 'background') {
        return { ok: true, steered_from: prev.id, ...summarize(next, { maxChars: 2000 }) };
      }
      await waitFor(next, SYNC_TIMEOUT_MS);
      return { ok: next.state === 'done', steered_from: prev.id, ...summarize(next) };
    }
    case 'clear_history': {
      let removed = 0;
      for (const [id, j] of jobs.entries()) {
        if (j.state !== 'running') {
          jobs.delete(id);
          removed++;
        }
      }
      return { ok: true, removed };
    }
    case 'list_models': {
      const models = await listAvailableModels(!!args.refresh);
      return { ok: true, active_model: activeModel, models };
    }
    case 'set_model': {
      activeModel = String(args.model ?? '').trim();
      return { ok: true, active_model: activeModel || 'opencode-default' };
    }
    case 'check_update': {
      return await checkLatestRelease(!!args.force);
    }
    case 'list_jobs': {
      return {
        ok: true,
        count: jobs.size,
        jobs: [...jobs.values()].map((j) => ({
          job_id: j.id,
          state: j.state,
          session_id: j.sessionId,
          ...(j.spec.title ? { title: j.spec.title } : {}),
          ...(j.spec.worktree ? { worktree: j.spec.worktree } : {}),
          cwd: j.spec.cwd,
          steps: j.steps,
          tool_calls: j.toolCalls,
          output_chars: j.text.length,
          started_at: new Date(j.startedAt).toISOString(),
          duration_ms: (j.finishedAt ?? Date.now()) - j.startedAt,
        })),
      };
    }
    case 'bridge_info': {
      return {
        ok: true,
        version: VERSION,
        runtime: RUNTIME,
        ...(DOCKER_CONTAINER ? { docker_container: DOCKER_CONTAINER } : {}),
        ...(WSL_DISTRO ? { wsl_distro: WSL_DISTRO } : {}),
        ...(OPENCODE_ATTACH ? { attach_url: OPENCODE_ATTACH } : {}),
        ...(PATH_MAP ? { path_map: PATH_MAP } : {}),
        opencode_cli: RUNTIME === 'local' ? resolveCli() : (process.env.OPENCODE_CLI || 'opencode'),
        default_cwd: DEFAULT_CWD,
        default_model: activeModel || 'opencode-default',
        default_agent: process.env.AGY_BRIDGE_AGENT || 'opencode-default',
        worker_proxy: WORKER_PROXY_POLICY,
        worker_proxy_probe: WORKER_PROXY_PROBE_URL,
        orchestrator_proxy: process.env.HTTPS_PROXY || process.env.HTTP_PROXY || 'none',
        log_dir: LOG_DIR,
        node: process.version,
        platform: process.platform,
        pid: process.pid,
      };
    }
    case 'board_create': {
      const title = String(args.title || '').trim();
      if (!title) throw new Error('title is required');
      const cwd = args.cwd || DEFAULT_CWD;
      if (RUNTIME === 'local' && !existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
      const meta = createBoardOnDisk(LOG_DIR, {
        boardId: args.board_id,
        title,
        goal: args.goal || '',
        cwd,
        maxHops: args.max_hops,
        monitorEnabled: args.monitor_enabled,
        monitorModel: args.monitor_model || '',
        monitorIdleSec: args.monitor_idle_sec,
        monitorMaxChecks: args.monitor_max_checks,
      });
      boards.set(meta.board_id, {
        meta,
        processedSeq: 0,
        watcher: null,
        pollTimer: null,
        monitorTimer: null,
      });
      activeBoardId = meta.board_id;
      ensureBoardWatcher(meta.board_id);
      if (meta.goal) {
        const initMsg = appendBoardMessage(LOG_DIR, meta.board_id, {
          from: 'coordinator',
          kind: 'system',
          text: `Board opened: ${meta.title}\nGoal: ${meta.goal}`,
        });
        processNewBoardMessages(meta.board_id, { skipRoutingSeqs: new Set([initMsg.seq]) });
      }
      return {
        ok: true,
        board_id: meta.board_id,
        title: meta.title,
        goal: meta.goal,
        cwd: meta.cwd,
        max_hops: meta.max_hops,
        monitor: meta.monitor,
        wait_cmd: `node "${SCRIPT_PATH}" wait --board ${meta.board_id}`,
      };
    }
    case 'board_post': {
      const boardId = String(args.board_id || activeBoardId || '').trim();
      if (!boardId) throw new Error('board_id is required (no active board)');
      const st = getBoardState(boardId);
      if (!st) throw new Error(`unknown board: ${boardId}`);
      if (st.meta.status !== 'active') {
        throw new Error(`board is not active: ${boardId} (status=${st.meta.status})`);
      }
      const message = String(args.message || '').trim();
      if (!message) throw new Error('message is required');
      ensureBoardWatcher(boardId);
      const record = appendBoardMessage(LOG_DIR, boardId, {
        from: args.from || 'coordinator',
        kind: args.kind,
        text: message,
      });
      processNewBoardMessages(boardId);
      return {
        ok: true,
        board_id: boardId,
        ...record,
        wait_cmd: `node "${SCRIPT_PATH}" wait --board ${boardId} --since ${record.seq}`,
      };
    }
    case 'board_read': {
      const boardId = String(args.board_id || activeBoardId || '').trim();
      if (!boardId) throw new Error('board_id is required (no active board)');
      const st = getBoardState(boardId);
      if (!st) throw new Error(`unknown board: ${boardId}`);
      processNewBoardMessages(boardId);
      const sinceSeq = typeof args.since_seq === 'number' ? args.since_seq : undefined;
      const limit = typeof args.limit === 'number' && args.limit > 0 ? args.limit : 50;
      const messages = readBoardMessages(LOG_DIR, boardId, { sinceSeq, limit });
      const workers = Object.values(st.meta.workers || {}).map((w) => summarizeBoardWorker(w, 600));
      return {
        ok: true,
        board_id: boardId,
        title: st.meta.title,
        goal: st.meta.goal,
        status: st.meta.status,
        max_hops: st.meta.max_hops,
        total_hops: st.meta.total_hops || 0,
        monitor: st.meta.monitor,
        workers,
        messages,
      };
    }
    case 'board_close': {
      const boardId = String(args.board_id || activeBoardId || '').trim();
      if (!boardId) throw new Error('board_id is required (no active board)');
      const st = getBoardState(boardId);
      if (!st) throw new Error(`unknown board: ${boardId}`);
      const status = args.status === 'cancelled' ? 'cancelled' : 'done';
      st.meta.status = status;
      if (st.meta.monitor) st.meta.monitor.state = 'stopped';
      stopBoardTimers(st);
      // Mark closed before killing so onBoardJobFinished cannot emit all_done
      // wakeups for a board that is being shut down.
      saveBoardMeta(LOG_DIR, st.meta);
      for (const job of jobs.values()) {
        if (job.spec?.boardId === boardId && job.state === 'running') {
          try { killJob(job); } catch { /* ignore */ }
        }
      }
      if (args.summary) {
        const msg = appendBoardMessage(LOG_DIR, boardId, {
          from: 'coordinator',
          kind: status === 'done' ? 'done' : 'system',
          text: String(args.summary).trim(),
        });
        st.processedSeq = Math.max(st.processedSeq, msg.seq);
        st.meta.processed_seq = st.processedSeq;
      }
      saveBoardMeta(LOG_DIR, st.meta);
      return { ok: true, board_id: boardId, status };
    }
    case 'board_retire': {
      const boardId = String(args.board_id || activeBoardId || '').trim();
      if (!boardId) throw new Error('board_id is required (no active board)');
      const st = getBoardState(boardId);
      if (!st) throw new Error(`unknown board: ${boardId}`);
      if (st.meta.status !== 'active') {
        throw new Error(`board is not active: ${boardId} (status=${st.meta.status})`);
      }
      const workerName = String(args.worker_name || '').trim();
      if (!workerName) throw new Error('worker_name is required');
      const worker = st.meta.workers?.[workerName];
      if (!worker) throw new Error(`unknown worker on board ${boardId}: ${workerName}`);

      const shouldRetire = args.retire !== false;
      if (shouldRetire) {
        worker.status = 'retired';
        worker.pending_queue = [];
        const reason = args.reason ? `: ${String(args.reason).trim()}` : '.';
        const msg = appendBoardMessage(LOG_DIR, boardId, {
          from: 'system',
          kind: 'system',
          text: `Retired @${workerName}${reason}`,
        });
        st.processedSeq = Math.max(st.processedSeq, msg.seq);
        st.meta.processed_seq = st.processedSeq;
        saveBoardMeta(LOG_DIR, st.meta);

        if (checkAllWorkersDone(st.meta)) {
          if (st.meta.monitor) st.meta.monitor.state = 'stopped';
          saveBoardMeta(LOG_DIR, st.meta);
          stopBoardTimers(st);
          writeWakeupSignal(LOG_DIR, boardId, {
            seq: msg.seq,
            reason: 'all_done',
            from: 'system',
            message: `All ${nonMonitorWorkers(st.meta).length} worker(s) completed or retired.`,
            all_done: true,
          });
        }
      } else {
        if (worker.status === 'retired') worker.status = 'waiting';
        saveBoardMeta(LOG_DIR, st.meta);
      }
      return { ok: true, board_id: boardId, worker_name: workerName, status: worker.status };
    }
    case 'open_panel': {
      const requested = args.board_id ? String(args.board_id).trim() : null;
      if (requested && getBoardState(requested)) {
        activeBoardId = requested;
      }
      return buildPanelSnapshot(2000, requested);
    }
    case 'panel_snapshot': {
      const limit = typeof args.output_chars === 'number' && args.output_chars > 0 ? args.output_chars : 2000;
      const requested = args.board_id ? String(args.board_id).trim() : null;
      return buildPanelSnapshot(limit, requested);
    }
    case 'panel_post': {
      const boardId = String(args.board_id || activeBoardId || '').trim();
      if (!boardId) throw new Error('board_id is required');
      const st = getBoardState(boardId);
      if (!st) throw new Error(`unknown board: ${boardId}`);
      if (st.meta.status !== 'active') {
        throw new Error(`board is not active: ${boardId} (status=${st.meta.status})`);
      }
      const message = String(args.message || '').trim();
      if (!message) throw new Error('message is required');
      ensureBoardWatcher(boardId);
      const record = appendBoardMessage(LOG_DIR, boardId, {
        from: args.from || 'user',
        kind: 'message',
        text: message,
      });
      processNewBoardMessages(boardId);
      return { ok: true, board_id: boardId, ...record };
    }
    default:
      throw new Error(`unknown tool: ${name}`);
  }
}

// ---------------------------------------------------------------- MCP plumbing

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n');
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function fail(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

async function handle(msg) {
  const { id, method, params } = msg;

  if (method === 'initialize') {
    return reply(id, {
      protocolVersion: params?.protocolVersion || '2024-11-05',
      capabilities: { tools: {}, resources: {} },
      serverInfo: { name: 'agy-opencode-bridge', version: VERSION },
    });
  }
  if (method === 'notifications/initialized' || method === 'initialized') return;
  if (method === 'ping') return reply(id, {});
  if (method === 'tools/list') return reply(id, { tools: TOOLS });

  if (method === 'resources/list') {
    return reply(id, {
      resources: [
        {
          uri: PANEL_URI,
          name: 'OpenCode Warband Panel',
          description: 'Live side-pane dashboard for OpenCode workers.',
          mimeType: 'text/html;profile=mcp-app',
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    });
  }

  if (method === 'resources/read') {
    const uri = params?.uri;
    if (uri !== PANEL_URI) {
      return fail(id, -32602, `unknown resource: ${uri}`);
    }
    if (!existsSync(PANEL_HTML_PATH)) {
      return fail(id, -32603, `panel html not found: ${PANEL_HTML_PATH}`);
    }
    const html = readFileSync(PANEL_HTML_PATH, 'utf8');
    return reply(id, {
      contents: [
        {
          uri: PANEL_URI,
          mimeType: 'text/html;profile=mcp-app',
          text: html,
          _meta: { ui: { prefersBorder: false } },
        },
      ],
    });
  }

  if (method === 'tools/call') {
    const name = params?.name;
    const args = params?.arguments || {};
    try {
      const out = await callTool(name, args);
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify(out, null, 2) }],
        structuredContent: out,
        isError: false,
      });
    } catch (e) {
      return reply(id, {
        content: [{ type: 'text', text: JSON.stringify({ ok: false, error: String(e?.message || e) }) }],
        isError: true,
      });
    }
  }

  if (id !== undefined) fail(id, -32601, `method not found: ${method}`);
}

// ---------------------------------------------------------------- CLI board & wait modes

function runBoardCli(argv) {
  const sub = argv[0];
  const rest = argv.slice(1);
  if (sub === 'post') {
    let boardId = process.env.AGY_BOARD_ID || '';
    let from = process.env.AGY_WORKER_NAME || 'coordinator';
    let kind;
    const textParts = [];
    for (let i = 0; i < rest.length; i++) {
      if ((rest[i] === '--board' || rest[i] === '-b') && rest[i + 1]) boardId = rest[++i];
      else if ((rest[i] === '--from' || rest[i] === '-f') && rest[i + 1]) from = rest[++i];
      else if (rest[i] === '--kind' && rest[i + 1]) kind = rest[++i];
      else textParts.push(rest[i]);
    }
    const text = textParts.join(' ').trim();
    if (!boardId || !text) {
      process.stderr.write('Usage: node agy-opencode-bridge.mjs board post [--board <id>] [--from <name>] [--kind <kind>] <message>\n');
      process.exit(2);
    }
    const rec = appendBoardMessage(LOG_DIR, boardId, { from, kind, text });
    process.stdout.write(JSON.stringify({ ok: true, board_id: boardId, ...rec }) + '\n');
    process.exit(0);
  }
  if (sub === 'read') {
    let boardId = process.env.AGY_BOARD_ID || '';
    let sinceSeq;
    let limit = 40;
    let asJson = false;
    for (let i = 0; i < rest.length; i++) {
      if ((rest[i] === '--board' || rest[i] === '-b') && rest[i + 1]) boardId = rest[++i];
      else if (rest[i] === '--since' && rest[i + 1]) sinceSeq = Number(rest[++i]);
      else if (rest[i] === '--limit' && rest[i + 1]) limit = Number(rest[++i]) || 40;
      else if (rest[i] === '--json') asJson = true;
    }
    if (!boardId) {
      process.stderr.write('Usage: node agy-opencode-bridge.mjs board read [--board <id>] [--since <seq>] [--limit <n>] [--json]\n');
      process.exit(2);
    }
    const meta = loadBoardMeta(LOG_DIR, boardId);
    const messages = readBoardMessages(LOG_DIR, boardId, { sinceSeq, limit });
    if (asJson) {
      process.stdout.write(JSON.stringify({ ok: true, board_id: boardId, meta, messages }, null, 2) + '\n');
    } else {
      const roster = Object.values(meta?.workers || {})
        .map((w) => `@${w.name}[${w.status}]`)
        .join(', ');
      const header = `Board ${boardId}${meta?.title ? ` — ${meta.title}` : ''}${roster ? `\nRoster: ${roster}` : ''}`;
      process.stdout.write(`${header}\n\n${formatBoardTranscript(messages, 12000)}\n`);
    }
    process.exit(0);
  }
  process.stderr.write('Usage: node agy-opencode-bridge.mjs board <post|read> ...\n');
  process.exit(2);
}

function runWaitBoardCli(boardId, sinceSeq, timeoutSec, pollMs) {
  const dir = boardDir(LOG_DIR, boardId);
  if (!existsSync(dir)) {
    process.stderr.write(`Board not found: ${boardId}\n`);
    process.exit(2);
  }
  const startMs = Date.now();
  const baseSeq = typeof sinceSeq === 'number' && !Number.isNaN(sinceSeq)
    ? sinceSeq
    : getLastSeq(LOG_DIR, boardId);
  let finished = false;
  let watcher = null;
  let timer = null;
  let deadline = null;

  const cleanup = () => {
    if (watcher) { try { watcher.close(); } catch { /* ignore */ } }
    if (timer) clearInterval(timer);
    if (deadline) clearTimeout(deadline);
  };

  const finishWith = (payload, code = 0) => {
    if (finished) return;
    finished = true;
    cleanup();
    process.stdout.write(JSON.stringify(payload, null, 2) + '\n');
    process.exit(code);
  };

  const check = () => {
    if (finished) return;
    const meta = loadBoardMeta(LOG_DIR, boardId);
    const wakeup = readWakeupSignal(LOG_DIR, boardId);
    if (wakeup) {
      const wakeupTs = Date.parse(wakeup.ts || '') || 0;
      const wakeupSeq = typeof wakeup.seq === 'number' ? wakeup.seq : 0;
      const isFresh = (wakeupSeq > baseSeq) || (wakeupTs > startMs);
      if (isFresh) {
        const messages = readBoardMessages(LOG_DIR, boardId, { sinceSeq: baseSeq, limit: 50 });
        finishWith({
          ok: true,
          board_id: boardId,
          reason: wakeup.reason || 'wakeup',
          wakeup,
          status: meta?.status || 'active',
          workers: Object.values(meta?.workers || {}).map((w) => ({
            name: w.name,
            role: w.role,
            status: w.status,
            model: w.model,
            worktree: w.worktree,
            current_job_id: w.current_job_id,
          })),
          messages,
        }, 0);
        return;
      }
    }
    if (meta && meta.status === 'active' && meta.max_hops_notified) {
      const messages = readBoardMessages(LOG_DIR, boardId, { sinceSeq: baseSeq, limit: 50 });
      finishWith({
        ok: true,
        board_id: boardId,
        reason: 'max_hops_reached',
        wakeup: wakeup || {
          board_id: boardId,
          seq: getLastSeq(LOG_DIR, boardId),
          reason: 'max_hops_reached',
          from: 'system',
          message: `@coordinator max_hops (${meta.max_hops || 12}) reached; paused further peer auto-handoffs.`,
          all_done: false,
        },
        status: meta.status,
        workers: Object.values(meta?.workers || {}).map((w) => ({
          name: w.name,
          role: w.role,
          status: w.status,
          model: w.model,
          worktree: w.worktree,
          current_job_id: w.current_job_id,
        })),
        messages,
      }, 0);
      return;
    }
    if (meta && (meta.status !== 'active' || checkAllWorkersDone(meta))) {
      const messages = readBoardMessages(LOG_DIR, boardId, { sinceSeq: baseSeq, limit: 50 });
      finishWith({
        ok: true,
        board_id: boardId,
        reason: meta.status !== 'active' ? `board_${meta.status}` : 'all_done',
        status: meta.status,
        workers: Object.values(meta.workers || {}).map((w) => ({
          name: w.name,
          role: w.role,
          status: w.status,
          model: w.model,
          worktree: w.worktree,
          current_job_id: w.current_job_id,
        })),
        messages,
      }, 0);
    }
  };

  check();
  try {
    watcher = watch(dir, () => check());
    watcher.on('error', () => { /* fallback polling handles it */ });
  } catch { /* ignore */ }
  timer = setInterval(check, pollMs);
  deadline = setTimeout(() => {
    finishWith({ ok: false, state: 'timeout', board_id: boardId }, 124);
  }, timeoutSec * 1000);
}

function runWaitCli(argv) {
  const targets = [];
  let boardId = '';
  let sinceSeq;
  let timeoutSec = 3600;
  let pollMs = 300;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--board' && argv[i + 1]) boardId = argv[++i];
    else if (argv[i] === '--since' && argv[i + 1]) sinceSeq = Number(argv[++i]);
    else if (argv[i] === '--timeout' && argv[i + 1]) timeoutSec = Number(argv[++i]) || 3600;
    else if (argv[i] === '--poll' && argv[i + 1]) pollMs = Math.max(50, Number(argv[++i]) || 300);
    else if (!argv[i].startsWith('--')) targets.push(argv[i]);
  }
  if (boardId) {
    runWaitBoardCli(boardId, sinceSeq, timeoutSec, pollMs);
    return;
  }
  if (targets.length === 0) {
    process.stderr.write('Usage: node agy-opencode-bridge.mjs wait <job_id|done_file_path> [...] [--timeout <sec>] [--poll <ms>]\n       node agy-opencode-bridge.mjs wait --board <board_id> [--since <seq>] [--timeout <sec>]\n');
    process.exit(2);
  }

  const donePaths = targets.map((t) =>
    (t.includes('\\') || t.includes('/') || t.endsWith('.json'))
      ? t
      : join(LOG_DIR, `${t}.done.json`)
  );

  ensureLogDir();
  const results = new Array(donePaths.length).fill(null);
  let finished = false;
  const watchers = [];
  let timer = null;
  let deadline = null;

  const cleanup = () => {
    for (const w of watchers) {
      try { w.close(); } catch { /* ignore */ }
    }
    if (timer) clearInterval(timer);
    if (deadline) clearTimeout(deadline);
  };

  const tryReadAll = () => {
    if (finished) return;
    let remaining = 0;
    for (let i = 0; i < donePaths.length; i++) {
      if (results[i]) continue;
      const p = donePaths[i];
      if (!existsSync(p)) { remaining++; continue; }
      try {
        const raw = readFileSync(p, 'utf8');
        if (!raw.trim()) { remaining++; continue; }
        results[i] = JSON.parse(raw);
      } catch {
        // File may still be mid-write/rename; next poll tick will read it cleanly.
        remaining++;
      }
    }
    if (remaining === 0) {
      finished = true;
      cleanup();
      if (results.length === 1) {
        process.stdout.write(JSON.stringify(results[0], null, 2) + '\n');
        process.exit(results[0].state === 'done' ? 0 : 1);
      } else {
        const allDone = results.every((r) => r.state === 'done');
        process.stdout.write(JSON.stringify({ ok: allDone, results }, null, 2) + '\n');
        process.exit(allDone ? 0 : 1);
      }
    }
  };

  tryReadAll();
  const watchedDirs = new Set(donePaths.map((p) => dirname(p)));
  for (const dir of watchedDirs) {
    try {
      const w = watch(dir, () => tryReadAll());
      w.on('error', () => { /* fallback polling handles it */ });
      watchers.push(w);
    } catch { /* ignore */ }
  }

  timer = setInterval(tryReadAll, pollMs);
  deadline = setTimeout(() => {
    if (finished) return;
    finished = true;
    cleanup();
    const payload = donePaths.length === 1
      ? { ok: false, state: 'timeout', done_file: donePaths[0] }
      : { ok: false, state: 'timeout', done_files: donePaths, completed: results.filter(Boolean).length };
    process.stdout.write(JSON.stringify(payload) + '\n');
    process.exit(124);
  }, timeoutSec * 1000);
}

// ---------------------------------------------------------------- entrypoint

function sameFile(a, b) {
  if (!a || !b) return false;
  try {
    return realpathSync(a).toLowerCase() === realpathSync(b).toLowerCase();
  } catch {
    return resolve(a).toLowerCase() === resolve(b).toLowerCase();
  }
}

const isMain = sameFile(process.argv[1], SCRIPT_PATH);

if (isMain && process.argv[2] === 'wait') {
  runWaitCli(process.argv.slice(3));
} else if (isMain && process.argv[2] === 'board') {
  runBoardCli(process.argv.slice(3));
} else if (isMain) {
  loadHistoryJobs();
  loadHistoryBoards();
  let stdinBuf = '';
  process.stdin.setEncoding('utf8');
  process.stdin.on('data', (chunk) => {
    stdinBuf += chunk;
    let i;
    while ((i = stdinBuf.indexOf('\n')) >= 0) {
      const line = stdinBuf.slice(0, i).trim();
      stdinBuf = stdinBuf.slice(i + 1);
      if (!line) continue;
      let msg;
      try { msg = JSON.parse(line); } catch { continue; }
      Promise.resolve(handle(msg)).catch((e) => {
        if (msg?.id !== undefined) fail(msg.id, -32603, String(e?.message || e));
      });
    }
  });
  process.stdin.on('end', () => process.exit(0));

  // keep the process alive; do not crash on stray writes
  process.stdout.on('error', () => {});
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));
}
