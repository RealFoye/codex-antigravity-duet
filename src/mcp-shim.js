// The duet MCP server that the apps start (`duet mcp --as <agent>`). An app may keep it running
// for days, so it holds no duet logic: the tool list and every tool call come from a short-lived
// worker process that runs duet's code as it is on disk now (`duet _mcp-describe` / `_mcp-call`).
// After `duet update`, running apps use the new version at once. When the tools themselves change,
// the shim tells the app to reload its tool list. Only a change to this file needs the apps to
// restart duet: bump SHIM_VERSION then, and `duet verify` will say so.
//
// Keep this file small and stable: it imports nothing from duet's own modules.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema, CallToolRequestSchema } from '@modelcontextprotocol/sdk/types.js';

export const SHIM_VERSION = 3;
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const duetHome = () => process.env.DUET_HOME || path.join(process.env.HOME || os.homedir(), '.duet');
export const serversDir = () => path.join(duetHome(), 'servers');

/** When duet's code or user-level runtime state last changed. */
export function codeStamp() {
  let t = 0;
  const see = (f) => { try { t = Math.max(t, fs.statSync(f).mtimeMs); } catch { /* gone */ } };
  for (const dir of ['src', 'bin']) {
    try { for (const f of fs.readdirSync(path.join(ROOT, dir))) see(path.join(ROOT, dir, f)); } catch { /* missing */ }
  }
  see(path.join(ROOT, 'package.json'));
  see(path.join(ROOT, 'package-lock.json'));
  see(path.join(duetHome(), 'state.json'));
  return t;
}

/** Run `duet <args>` with `input` as JSON on stdin; the last line of its output is the JSON answer. */
function worker(args, input, timeoutMs) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', CLI, ...args], { env: process.env, stdio: ['pipe', 'pipe', 'pipe'] });
    } catch (e) { resolve({ error: e.message }); return; }
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8').on('data', (c) => { out += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { err = (err + c).slice(-4000); });
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', (e) => { clearTimeout(timer); resolve({ error: e.message }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      try { resolve({ value: JSON.parse(out.trim().split('\n').pop()) }); } catch {
        resolve({ error: (err.trim() || `exited with code ${code}`).split('\n').slice(-8).join('\n') });
      }
    });
    child.stdin.end(JSON.stringify(input ?? {}));
  });
}

async function describe(me) {
  const stamp = codeStamp();
  const r = await worker(['_mcp-describe', me], {}, 90000);
  if (r.value) return { ...r.value, stamp };
  return { version: '0', tools: [], hash: '', stamp, error: r.error, instructions: `duet could not load its tools: ${r.error}` };
}

/** The duet servers running in apps now (from their heartbeat files): [{side, pid, started, shim, served, version}]. */
export function runningShims() {
  const dir = serversDir();
  const found = [];
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return found; }
  for (const f of files) {
    let d;
    try { d = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
    let alive = false;
    try { process.kill(d.pid, 0); alive = true; } catch (e) { alive = e.code === 'EPERM'; }
    if (alive) found.push(d); else fs.rmSync(path.join(dir, f), { force: true });
  }
  return found;
}

export async function runShim(me) {
  let described = await describe(me);
  const server = new Server({ name: 'duet', version: described.version }, { capabilities: { tools: { listChanged: true } }, instructions: described.instructions });
  const started = Date.now();
  let served = null;
  const beatFile = path.join(serversDir(), `${process.pid}.json`);
  const beat = () => {
    try {
      fs.mkdirSync(serversDir(), { recursive: true });
      fs.writeFileSync(beatFile, JSON.stringify({ side: me, pid: process.pid, started, shim: SHIM_VERSION, served, version: described.version }));
    } catch { /* not essential */ }
  };

  // After an update, load the tool list again; tell the app if the tools changed.
  async function refresh() {
    if (codeStamp() === described.stamp && !described.error) return;
    const d = await describe(me);
    if (d.error) return;
    const changed = d.hash !== described.hash;
    described = d;
    beat();
    if (changed && served !== null) server.sendToolListChanged().catch(() => {});
  }

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    await refresh();
    served = described.hash;
    beat();
    return { tools: described.tools };
  });

  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    await refresh();
    // Keep the call alive in clients that support progress while the worker runs (task_wait can take minutes).
    const token = req.params._meta?.progressToken;
    let n = 0;
    const timer = token !== undefined
      ? setInterval(() => { extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: ++n, message: 'duet is working' } }).catch(() => {}); }, 10000)
      : null;
    try {
      const r = await worker(['_mcp-call', me], { name: req.params.name, arguments: req.params.arguments || {} }, 20 * 60 * 1000);
      if (r.value) return r.value;
      return { content: [{ type: 'text', text: `duet could not run ${req.params.name}: ${r.error}` }], isError: true };
    } finally {
      if (timer) clearInterval(timer);
    }
  });

  const bye = () => { try { fs.rmSync(beatFile, { force: true }); } catch { /* gone */ } };
  process.on('exit', bye);
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, () => process.exit(0));
  beat();
  await server.connect(new StdioServerTransport());
}
