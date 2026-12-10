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

const VERSION = '0.8.6';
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

function startJob({ prompt, cwd, agent, model, sessionId, worktree, title, auto, env, workerProxy }) {
  const opencodeArgs = ['run', '--format', 'json', '--archived'];
  if (OPENCODE_ATTACH) opencodeArgs.push('--attach', OPENCODE_ATTACH);
  if (auto !== false) opencodeArgs.push('--auto');
  if (sessionId) opencodeArgs.push('--session', sessionId);
  if (agent) opencodeArgs.push('--agent', agent);
  if (model) opencodeArgs.push('--model', model);
  if (worktree) opencodeArgs.push('--worktree', worktree === true ? '' : worktree);
  if (title) opencodeArgs.push('--title', title);
  opencodeArgs.push('--', prompt);

  const spawnSpec = buildSpawnSpec(opencodeArgs, cwd);
  const spec = {
    prompt, cwd, agent, model, sessionId, worktree, title,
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
    name: 'open_panel',
    title: 'OpenCode Warband',
    description: 'Open the OpenCode Warband dashboard in the side pane to monitor running and completed OpenCode workers in real time.',
    inputSchema: { type: 'object', properties: {} },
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
    description: 'Internal app-only tool returning live worker snapshots for the OpenCode Warband panel.',
    inputSchema: {
      type: 'object',
      properties: {
        output_chars: { type: 'integer', description: 'Max tail output chars per job.' },
      },
    },
    _meta: {
      ui: { visibility: ['app'] },
    },
  }
];

function buildPanelSnapshot(maxOutputChars = 2000) {
  const list = [...jobs.values()]
    .sort((a, b) => b.startedAt - a.startedAt)
    .map((j) => summarize(j, { outputMode: 'tail', maxChars: maxOutputChars }));
  return {
    ok: true,
    updated_at: new Date().toISOString(),
    bridge: {
      version: VERSION,
      default_model: activeModel || 'opencode-default',
      default_cwd: DEFAULT_CWD,
      worker_proxy: WORKER_PROXY_POLICY,
    },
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
      const prompt = String(args.prompt || '').trim();
      if (!prompt) throw new Error('prompt is required');
      const cwd = args.cwd || DEFAULT_CWD;
      if (RUNTIME === 'local' && !existsSync(cwd)) throw new Error(`cwd does not exist: ${cwd}`);
      const { env, used } = await workerEnv();
      const job = startJob({
        prompt,
        cwd,
        agent: args.agent || process.env.AGY_BRIDGE_AGENT || undefined,
        model: args.model || activeModel || undefined,
        sessionId: args.session_id,
        worktree: args.worktree,
        title: args.title,
        auto: true,
        env,
        workerProxy: used,
      });
      if ((args.mode || 'sync') === 'background') {
        return { ok: true, ...summarize(job, { maxChars: 2000 }) };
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
      const next = startJob({
        prompt: instruction,
        cwd: prev.spec.cwd || DEFAULT_CWD,
        agent: prev.spec.agent || process.env.AGY_BRIDGE_AGENT || undefined,
        model: prev.spec.model || activeModel || undefined,
        sessionId: prev.sessionId || prev.spec.sessionId || undefined,
        worktree: prev.spec.worktree,
        title: prev.spec.title ? `${prev.spec.title} (steered)` : `steered ${prev.id}`,
        auto: true,
        env,
        workerProxy: used,
      });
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
    case 'open_panel':
      return buildPanelSnapshot(2000);
    case 'panel_snapshot': {
      const limit = typeof args.output_chars === 'number' && args.output_chars > 0 ? args.output_chars : 2000;
      return buildPanelSnapshot(limit);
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

// ---------------------------------------------------------------- CLI wait mode

function runWaitCli(argv) {
  const targets = [];
  let timeoutSec = 3600;
  let pollMs = 300;
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--timeout' && argv[i + 1]) timeoutSec = Number(argv[++i]) || 3600;
    else if (argv[i] === '--poll' && argv[i + 1]) pollMs = Math.max(50, Number(argv[++i]) || 300);
    else if (!argv[i].startsWith('--')) targets.push(argv[i]);
  }
  if (targets.length === 0) {
    process.stderr.write('Usage: node agy-opencode-bridge.mjs wait <job_id|done_file_path> [...] [--timeout <sec>] [--poll <ms>]\n');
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
} else if (isMain) {
  loadHistoryJobs();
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
