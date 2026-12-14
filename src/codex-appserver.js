// A small JSON-RPC client for `codex app-server`, the interface the Codex app and
// IDE extensions use. Threads started through it are ordinary Codex threads: the
// Codex app lists them under the project of their folder, and the user can open
// and continue them there.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths } from './paths.js';
import readline from 'node:readline';

export const CLIENT_INFO = { name: 'duet', title: 'codex-antigravity-duet', version: '0.8.0' };

export class AppServer {
  /** Spawn `<bin> app-server` and run the initialize handshake. */
  static async start(bin, { cwd, env, eventsFile, onSpawn } = {}) {
    const s = new AppServer(bin, { cwd, env, eventsFile, onSpawn });
    await s.request('initialize', { clientInfo: CLIENT_INFO, capabilities: { experimentalApi: true } }, 30000);
    s.notify('initialized');
    return s;
  }

  constructor(bin, { cwd, env, eventsFile, onSpawn }) {
    this.nextId = 0;
    this.pending = new Map();
    this.listeners = new Set();
    this.stderr = '';
    this.exited = null;
    this.events = eventsFile ? fs.createWriteStream(eventsFile, { flags: 'a' }) : null;
    this.child = spawn(bin, ['app-server'], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    if (this.child.pid) onSpawn?.(this.child.pid);
    this.child.stderr.setEncoding('utf8').on('data', (c) => { this.stderr = (this.stderr + c).slice(-8000); });
    this.child.stdin.on('error', () => { /* the server died; the exit handler reports it */ });
    const fail = (why) => {
      if (this.exited) return;
      this.exited = why;
      for (const { reject } of this.pending.values()) reject(new Error(why));
      this.pending.clear();
      for (const fn of this.listeners) fn({ method: '__exit', params: { reason: why } });
    };
    this.child.on('error', (e) => fail(`could not start ${bin} app-server: ${e.message}`));
    this.child.on('close', (code) => fail(`codex app-server exited (code ${code})${this.stderr.trim() ? `: ${this.stderr.trim().split('\n').slice(-3).join(' ')}` : ''}`));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.onLine(line));
  }

  onLine(line) {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    // Keep the event log small: streaming deltas are noise once the item completes.
    if (this.events && !/\/delta$|Delta$/.test(msg.method || '')) this.events.write(line + '\n');
    if (msg.id != null && !msg.method) {
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      clearTimeout(p.timer);
      if (msg.error) p.reject(new Error(`${p.method}: ${msg.error.message || JSON.stringify(msg.error)}`));
      else p.resolve(msg.result);
      return;
    }
    if (msg.method && msg.id != null) { this.answerServerRequest(msg); return; }
    if (msg.method) for (const fn of this.listeners) { try { fn(msg); } catch { /* a bad listener must not kill the run */ } }
  }

  /**
   * Nobody is watching a delegated run, so anything Codex would ask a person is
   * declined (the sandbox and approval policy should make this rare).
   */
  answerServerRequest(msg) {
    const decline = { 'item/commandExecution/requestApproval': { decision: 'decline' }, 'item/fileChange/requestApproval': { decision: 'decline' } };
    if (decline[msg.method]) this.send({ jsonrpc: '2.0', id: msg.id, result: decline[msg.method] });
    else this.send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: `duet cannot answer ${msg.method}: this is a delegated run with no one watching` } });
  }

  send(obj) {
    if (this.exited) return;
    try { this.child.stdin.write(JSON.stringify(obj) + '\n'); } catch { /* exit handler reports it */ }
  }

  notify(method, params) { this.send({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }); }

  request(method, params = {}, timeoutMs = 120000) {
    if (this.exited) return Promise.reject(new Error(this.exited));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`${method}: no answer from codex app-server after ${timeoutMs / 1000}s`)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer, method });
      this.send({ jsonrpc: '2.0', id, method, params });
    });
  }

  onNotification(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  close() {
    this.events?.end();
    if (!this.exited) { try { this.child.kill('SIGTERM'); } catch { /* gone */ } }
  }
}

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);

/**
 * The Codex app project that holds `folder` (the deepest root containing it), creating
 * one named after the folder if there is none, so the thread shows up next to the
 * user's other work on that folder. Returns null if this Codex has no project API.
 */
export async function ensureCodexProject(server, folder) {
  let dir = realpath(folder);
  let name = path.basename(dir);
  // Antigravity's agent often works in its own scratch folder (~/.gemini/antigravity/brain/<conversation>/scratch/…).
  // That is no project of the user's: gather all such tasks in one Codex project instead of a new one each time.
  const scratch = realpath(path.join(paths.geminiHome, 'antigravity', 'brain'));
  if (inside(dir, scratch)) { dir = scratch; name = 'Antigravity scratch'; }
  let projects = [];
  try {
    let cursor = null;
    do {
      const r = await server.request('project/list', { limit: 200, cursor }, 30000);
      projects = projects.concat(r.data || []);
      cursor = r.nextCursor;
    } while (cursor);
  } catch { return null; }
  let best = null;
  for (const p of projects) {
    for (const r of p.roots || []) {
      const root = realpath(r.path);
      if (inside(dir, root) && (!best || root.length > best.root.length)) best = { id: p.id, name: p.name, root };
    }
  }
  if (best) return { ...best, created: false };
  try {
    const r = await server.request('project/create', { idempotencyKey: `duet:${dir}`, name, roots: [{ path: dir }] }, 30000);
    return { id: r.project.id, name: r.project.name, root: dir, created: true };
  } catch { return null; }
}
