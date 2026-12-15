/**
 * Shared collaboration board persistence and message parsing for OpenCode Warband.
 * Zero-dependency Node ESM module shared between the MCP bridge and CLI subcommands.
 */

import { randomUUID } from 'node:crypto';
import {
  existsSync, mkdirSync, appendFileSync, readdirSync,
  readFileSync, writeFileSync, renameSync, statSync,
  openSync, closeSync, unlinkSync,
} from 'node:fs';
import { join } from 'node:path';

const LOCK_NAME = '.board.lock';
const LOCK_STALE_MS = 5000;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_RETRY_MS = 5;

// SharedArrayBuffer available in all supported Node versions; falls back to a
// bounded busy-spin if Atomics.wait is unavailable (e.g. main-thread restrictions).
const SLEEP_BUF = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) {
  try {
    Atomics.wait(SLEEP_BUF, 0, 0, ms);
  } catch {
    const end = Date.now() + ms;
    while (Date.now() < end) { /* spin */ }
  }
}

/**
 * Acquire an exclusive advisory lockfile for a board directory.
 * Uses `openSync(path, 'wx')` so only one process can create it. A lockfile
 * whose mtime is older than LOCK_STALE_MS is assumed to belong to a crashed
 * writer and is evicted. Throws after LOCK_TIMEOUT_MS to avoid spinning forever.
 */
export function acquireBoardLock(lockPath, opts = {}) {
  const timeoutMs = opts.timeoutMs ?? LOCK_TIMEOUT_MS;
  const staleMs = opts.staleMs ?? LOCK_STALE_MS;
  const started = Date.now();
  for (;;) {
    try {
      closeSync(openSync(lockPath, 'wx'));
      return;
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > staleMs) {
          try { unlinkSync(lockPath); } catch { /* already gone */ }
          continue;
        }
      } catch {
        // Lock disappeared between open and stat; retry immediately.
        continue;
      }
      if (Date.now() - started > timeoutMs) {
        throw new Error(`board lock timeout: ${lockPath}`);
      }
      sleepSync(LOCK_RETRY_MS);
    }
  }
}

/**
 * Release a lockfile acquired with acquireBoardLock, ignoring races where the
 * file was already evicted.
 */
export function releaseBoardLock(lockPath) {
  try { unlinkSync(lockPath); } catch { /* already released */ }
}

export const RESERVED_NAMES = new Set(['all', 'coordinator', 'user', 'system']);

/**
 * Normalize a worker roster name to lowercase [a-z0-9_-].
 */
export function normalizeWorkerName(name) {
  return String(name || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

/**
 * Extract unique @mentions from message text, ignoring email addresses.
 */
export function parseMentions(text) {
  const src = String(text || '');
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s([{"'`.,;:!?，。；：！？])@([a-zA-Z0-9][a-zA-Z0-9_-]{0,31})(?=$|[\s)\]}"'`.,;:!?，。；：！？/])/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const name = m[1].toLowerCase();
    if (!seen.has(name)) {
      seen.add(name);
      found.push(name);
    }
  }
  return found;
}

/**
 * Extract unique #seq numeric references from message text.
 */
export function parseRefs(text) {
  const src = String(text || '');
  const found = [];
  const seen = new Set();
  const re = /(?:^|[\s([{"'`.,;:!?，。；：！？])#(\d+)(?=$|[\s)\]}"'`.,;:!?，。；：！？])/g;
  let m;
  while ((m = re.exec(src)) !== null) {
    const n = parseInt(m[1], 10);
    if (n > 0 && !seen.has(n)) {
      seen.add(n);
      found.push(n);
    }
  }
  return found;
}

/**
 * Detect whether a message declares task completion via [done].
 */
export function hasDoneTag(text) {
  return /\[done\]/i.test(String(text || ''));
}

function atomicWriteJson(filePath, data) {
  const payload = JSON.stringify(data, null, 2);
  const tmp = `${filePath}.${process.pid}.tmp`;
  writeFileSync(tmp, payload, 'utf8');
  try {
    renameSync(tmp, filePath);
  } catch {
    writeFileSync(filePath, payload, 'utf8');
  }
}

export function boardsRoot(logDir) {
  const root = join(logDir, 'boards');
  try { mkdirSync(root, { recursive: true }); } catch { /* ignore */ }
  return root;
}

export function boardDir(logDir, boardId) {
  return join(boardsRoot(logDir), boardId);
}

export function boardMetaPath(logDir, boardId) {
  return join(boardDir(logDir, boardId), 'meta.json');
}

export function boardMessagesPath(logDir, boardId) {
  return join(boardDir(logDir, boardId), 'board.jsonl');
}

export function boardWakeupPath(logDir, boardId) {
  return join(boardDir(logDir, boardId), 'wakeup.json');
}

/**
 * Create a new collaboration board on disk.
 */
export function createBoard(logDir, opts = {}) {
  const id = opts.boardId
    ? normalizeWorkerName(opts.boardId)
    : `wb_${randomUUID().slice(0, 8)}`;
  if (!id) throw new Error('invalid board_id');
  if (existsSync(boardMetaPath(logDir, id))) {
    throw new Error(`board already exists: ${id}`);
  }
  const dir = boardDir(logDir, id);
  mkdirSync(dir, { recursive: true });

  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const monitorIdleSec = typeof opts.monitorIdleSec === 'number' && opts.monitorIdleSec >= 1
    ? Math.floor(opts.monitorIdleSec)
    : 180;
  const monitorEnabled = opts.monitorEnabled !== false;
  const monitorMaxChecks = typeof opts.monitorMaxChecks === 'number' && opts.monitorMaxChecks >= 1
    ? Math.floor(opts.monitorMaxChecks)
    : 5;

  const meta = {
    board_id: id,
    title: String(opts.title || id).trim(),
    goal: String(opts.goal || '').trim(),
    cwd: String(opts.cwd || '').trim(),
    status: 'active', // active | done | cancelled
    created_at: nowIso,
    updated_at: nowIso,
    last_activity_at: now,
    max_hops: typeof opts.maxHops === 'number' && opts.maxHops >= 1 ? Math.floor(opts.maxHops) : 12,
    total_hops: 0,
    max_hops_notified: false,
    // Highest board seq already routed by the bridge; survives restarts so a
    // restarted bridge can replay only messages it has not seen yet.
    processed_seq: 0,
    monitor: {
      enabled: monitorEnabled,
      model: String(opts.monitorModel || '').trim(),
      idle_sec: monitorIdleSec,
      max_checks: monitorMaxChecks,
      last_check_at: 0,
      checks: 0,
      state: monitorEnabled ? 'watching' : 'disabled', // disabled | watching | checking | stopped
    },
    workers: {},
  };

  atomicWriteJson(boardMetaPath(logDir, id), meta);
  const msgFile = boardMessagesPath(logDir, id);
  if (!existsSync(msgFile)) {
    writeFileSync(msgFile, '', 'utf8');
  }
  return meta;
}

/**
 * Load board metadata from disk, returning null if missing or malformed.
 */
export function loadBoardMeta(logDir, boardId) {
  if (!boardId) return null;
  const p = boardMetaPath(logDir, boardId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Persist updated board metadata atomically.
 */
export function saveBoardMeta(logDir, meta) {
  if (!meta?.board_id) throw new Error('meta.board_id is required');
  const dir = boardDir(logDir, meta.board_id);
  mkdirSync(dir, { recursive: true });
  meta.updated_at = new Date().toISOString();
  atomicWriteJson(boardMetaPath(logDir, meta.board_id), meta);
  return meta;
}

/**
 * List all boards ordered by most recently updated first.
 */
export function listBoards(logDir, limit = 30) {
  const root = boardsRoot(logDir);
  if (!existsSync(root)) return [];
  const entries = [];
  for (const dirent of readdirSync(root, { withFileTypes: true })) {
    if (!dirent.isDirectory()) continue;
    const meta = loadBoardMeta(logDir, dirent.name);
    if (!meta) continue;
    let mtimeMs = 0;
    try { mtimeMs = statSync(boardMetaPath(logDir, dirent.name)).mtimeMs; } catch { /* ignore */ }
    entries.push({ meta, sortKey: meta.last_activity_at || mtimeMs });
  }
  entries.sort((a, b) => b.sortKey - a.sortKey);
  return entries.slice(0, limit).map((e) => e.meta);
}

/**
 * Read messages from board.jsonl with optional sinceSeq and limit filters.
 */
export function readBoardMessages(logDir, boardId, opts = {}) {
  const p = boardMessagesPath(logDir, boardId);
  if (!existsSync(p)) return [];
  let raw = '';
  try { raw = readFileSync(p, 'utf8'); } catch { return []; }
  const msgs = [];
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const m = JSON.parse(trimmed);
      if (typeof opts.sinceSeq === 'number' && m.seq <= opts.sinceSeq) continue;
      msgs.push(m);
    } catch { /* ignore malformed line */ }
  }
  if (typeof opts.limit === 'number' && opts.limit > 0 && msgs.length > opts.limit) {
    // With an explicit sinceSeq this is a forward cursor: return the oldest N
    // messages after that cursor so callers can page. Without sinceSeq it is a
    // tail read, so keep the most recent N.
    return typeof opts.sinceSeq === 'number' ? msgs.slice(0, opts.limit) : msgs.slice(-opts.limit);
  }
  return msgs;
}

/**
 * Return the highest message sequence number currently on the board.
 */
export function getLastSeq(logDir, boardId) {
  const msgs = readBoardMessages(logDir, boardId);
  return msgs.length > 0 ? msgs[msgs.length - 1].seq : 0;
}

/**
 * Append a new message to board.jsonl and return the persisted message record.
 */
export function appendBoardMessage(logDir, boardId, entry) {
  const dir = boardDir(logDir, boardId);
  mkdirSync(dir, { recursive: true });
  const msgPath = boardMessagesPath(logDir, boardId);
  const text = String(entry.text || '').trim();
  if (!text) throw new Error('message text is required');

  const mentions = Array.isArray(entry.mentions) ? entry.mentions : parseMentions(text);
  const refs = Array.isArray(entry.refs) ? entry.refs : parseRefs(text);
  const isDone = hasDoneTag(text);
  const kind = entry.kind || (isDone ? 'done' : 'message');

  const record = {
    seq: 0, // assigned under the lock below
    ts: new Date().toISOString(),
    from: String(entry.from || 'coordinator').trim().toLowerCase(),
    text,
    mentions,
    refs,
    kind,
    ...(entry.jobId ? { job_id: entry.jobId } : {}),
    ...(typeof entry.hop === 'number' ? { hop: entry.hop } : {}),
  };

  const lockPath = join(dir, LOCK_NAME);
  acquireBoardLock(lockPath);
  try {
    // Re-read the sequence under the lock: concurrent posters (including other
    // processes) must serialize so no two messages share a seq.
    record.seq = getLastSeq(logDir, boardId) + 1;
    appendFileSync(msgPath, JSON.stringify(record) + '\n', 'utf8');
  } finally {
    releaseBoardLock(lockPath);
  }
  return record;
}

/**
 * Write a coordinator wakeup signal file atomically.
 */
export function writeWakeupSignal(logDir, boardId, signal) {
  const dir = boardDir(logDir, boardId);
  mkdirSync(dir, { recursive: true });
  const payload = {
    board_id: boardId,
    ts: new Date().toISOString(),
    ...signal,
  };
  atomicWriteJson(boardWakeupPath(logDir, boardId), payload);
  return payload;
}

/**
 * Read the latest coordinator wakeup signal file, if present.
 */
export function readWakeupSignal(logDir, boardId) {
  const p = boardWakeupPath(logDir, boardId);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Format board messages into a compact human/LLM-readable transcript.
 */
export function formatBoardTranscript(messages, maxChars = 8000) {
  if (!Array.isArray(messages) || messages.length === 0) return '(board is empty)';
  const lines = messages.map((m) => {
    const tag = m.kind && m.kind !== 'message' ? ` [${m.kind}]` : '';
    const time = m.ts ? m.ts.slice(11, 19) : '';
    return `#${m.seq} ${time} @${m.from}${tag}: ${m.text}`;
  });
  let out = lines.join('\n');
  if (out.length > maxChars) {
    out = `[... earlier board messages truncated]\n` + out.slice(-maxChars);
  }
  return out;
}
