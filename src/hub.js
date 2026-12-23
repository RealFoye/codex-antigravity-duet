// The shared hub: one SQLite file both agents (and the CLI) read and write.
// Several processes open it at once (Codex's MCP server, Antigravity's MCP
// server, background Codex runners), so it runs in WAL mode with a busy timeout.
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import path from 'node:path';
import { paths, ensureDir } from './paths.js';

export { AGENTS } from './agents.js';
export const TERMINAL = new Set(['done', 'failed', 'cancelled']);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS tasks (
  id          TEXT PRIMARY KEY,
  from_agent  TEXT NOT NULL,
  to_agent    TEXT NOT NULL,
  title       TEXT NOT NULL,
  prompt      TEXT NOT NULL,
  cwd         TEXT,
  status      TEXT NOT NULL DEFAULT 'queued',
  result      TEXT,
  error       TEXT,
  external_id TEXT,
  parent_id   TEXT,
  options     TEXT NOT NULL DEFAULT '{}',
  meta        TEXT NOT NULL DEFAULT '{}',
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  finished_at TEXT
);
CREATE INDEX IF NOT EXISTS tasks_to ON tasks(to_agent, status);
CREATE TABLE IF NOT EXISTS messages (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  from_agent TEXT NOT NULL,
  to_agent   TEXT NOT NULL,
  thread     TEXT,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  read_at    TEXT
);
CREATE INDEX IF NOT EXISTS messages_to ON messages(to_agent, read_at);
CREATE TABLE IF NOT EXISTS prefs (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`;

const now = () => new Date().toISOString();

function rowToTask(row) {
  if (!row) return null;
  return {
    ...row,
    options: JSON.parse(row.options || '{}'),
    meta: JSON.parse(row.meta || '{}'),
  };
}

export class Hub {
  constructor(dbPath = paths.hubDb) {
    ensureDir(path.dirname(dbPath));
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
    this.db.exec(SCHEMA);
  }

  close() { this.db.close(); }

  // ---- tasks -------------------------------------------------------------

  /** Throws (with `staleSession` set) if another open task is using the conversation `options.session_id`. */
  createTask({ from, to, title, prompt, cwd = null, options = {}, parentId = null, externalId = null }) {
    const id = 't_' + crypto.randomBytes(4).toString('hex');
    const t = now();
    // Check and insert in one step: two processes must not start a turn in the same conversation.
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const busy = options.session_id ? this.db.prepare(`SELECT id FROM tasks WHERE to_agent = ? AND status IN ('queued', 'running')
                     AND (external_id = ? OR json_extract(options, '$.session_id') = ?)`).get(to, options.session_id, options.session_id) : null;
      if (busy) throw Object.assign(new Error(`Task ${busy.id} is still running in this conversation; wait for it first.`), { staleSession: true });
      this.db.prepare(`INSERT INTO tasks (id, from_agent, to_agent, title, prompt, cwd, options, parent_id, external_id, created_at, updated_at)
                       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(id, from, to, title, prompt, cwd, JSON.stringify(options), parentId, externalId, t, t);
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return this.getTask(id);
  }

  getTask(id) {
    return rowToTask(this.db.prepare('SELECT * FROM tasks WHERE id = ?').get(id));
  }

  /** Patch a task. `meta` is shallow-merged into the stored meta. */
  updateTask(id, patch) {
    const cur = this.getTask(id);
    if (!cur) throw new Error(`No task ${id}`);
    const next = { ...patch };
    if (patch.meta) next.meta = JSON.stringify({ ...cur.meta, ...patch.meta });
    if (patch.options) next.options = JSON.stringify(patch.options);
    if (patch.status && TERMINAL.has(patch.status) && !cur.finished_at) next.finished_at = now();
    if (patch.status && !TERMINAL.has(patch.status)) next.finished_at = null;
    next.updated_at = now();
    const cols = Object.keys(next);
    this.db.prepare(`UPDATE tasks SET ${cols.map((c) => `${c} = ?`).join(', ')} WHERE id = ?`)
      .run(...cols.map((c) => next[c]), id);
    return this.getTask(id);
  }

  listTasks({ to, from, status, limit = 20 } = {}) {
    const where = [];
    const args = [];
    if (to) { where.push('to_agent = ?'); args.push(to); }
    if (from) { where.push('from_agent = ?'); args.push(from); }
    if (status === 'open') where.push(`status IN ('queued', 'running')`);
    else if (status) { where.push('status = ?'); args.push(status); }
    const sql = `SELECT * FROM tasks ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
                 ORDER BY created_at DESC LIMIT ?`;
    return this.db.prepare(sql).all(...args, limit).map(rowToTask);
  }

  /** All tasks in a review loop share one worktree; find them by its path. */
  tasksWithWorktree(wtPath) {
    return this.db.prepare('SELECT * FROM tasks WHERE meta LIKE ?').all(`%${JSON.stringify(wtPath).slice(1, -1)}%`)
      .map(rowToTask)
      .filter((t) => t.meta.worktree?.path === wtPath);
  }

  countOpen(to) {
    return this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE to_agent = ? AND status IN ('queued', 'running')`).get(to).n;
  }

  // ---- preferences (e.g. the model the user chose for each side) -----------

  getPref(key) {
    const row = this.db.prepare('SELECT value FROM prefs WHERE key = ?').get(key);
    return row ? JSON.parse(row.value) : null;
  }

  setPref(key, value) {
    this.db.prepare('INSERT INTO prefs (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(key, JSON.stringify(value));
  }

  /** Read, change and store a preference in one step, so that two processes cannot overwrite each other. */
  updatePref(key, change) {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const before = this.getPref(key);
      const after = change(before);
      if (JSON.stringify(after) !== JSON.stringify(before)) this.setPref(key, after);
      this.db.exec('COMMIT');
      return after;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---- messages ----------------------------------------------------------

  addMessage({ from, to, body, thread = null }) {
    const r = this.db.prepare('INSERT INTO messages (from_agent, to_agent, thread, body, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(from, to, thread, body, now());
    return this.db.prepare('SELECT * FROM messages WHERE id = ?').get(r.lastInsertRowid);
  }

  inbox(agent, { unreadOnly = true, markRead = true, limit = 20 } = {}) {
    const rows = this.db.prepare(`SELECT * FROM messages WHERE to_agent = ? ${unreadOnly ? 'AND read_at IS NULL' : ''}
                                  ORDER BY id ASC LIMIT ?`).all(agent, limit);
    if (markRead && rows.length) {
      const stmt = this.db.prepare('UPDATE messages SET read_at = ? WHERE id = ? AND read_at IS NULL');
      const t = now();
      for (const r of rows) stmt.run(t, r.id);
    }
    return rows;
  }

  unreadCount(agent) {
    return this.db.prepare('SELECT COUNT(*) AS n FROM messages WHERE to_agent = ? AND read_at IS NULL').get(agent).n;
  }
}

let shared;
/** One Hub per process. */
export function hub() {
  if (!shared) shared = new Hub();
  return shared;
}

/** Close the shared Hub handle (used in tests before deleting a temp HOME on Windows). */
export function closeHub() {
  if (!shared) return;
  try { shared.close(); } catch { /* already closed */ }
  shared = null;
}
