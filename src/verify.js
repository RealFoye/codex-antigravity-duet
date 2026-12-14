// `duet verify`: check that duet is installed and works the way each app will run it.
// It starts the MCP server exactly as Codex's config and Antigravity's plugin say and
// lists its tools. No model is called and no tokens are used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { paths, duetServerProcesses } from './paths.js';
import { runningShims, SHIM_VERSION } from './mcp-shim.js';
import { describeTools, VERSION } from './mcp.js';
import { AGENTS, installedAgents, peersOf, claudeBin, claudeInstalled } from './agents.js';
import { readCodexConfig } from './codex-config.js';
import { loadState } from './state.js';
import { codexInfo } from './status.js';
import { agyInstalled, agyVersion, AGY_INSTALL } from './agy.js';
import { findApp, rpc, appModels } from './ag-app.js';
import { hub } from './hub.js';

const MIN_NODE = [22, 13];
const REINSTALL = 'node bin/duet.js install';

function withTimeout(promise, ms, what) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what}: no answer within ${ms / 1000}s`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** Start an MCP server the way an app would and return its tool names. */
async function toolsOf({ command, args = [], env = {} }) {
  const transport = new StdioClientTransport({ command, args, env: { ...process.env, ...env }, stderr: 'pipe' });
  const client = new Client({ name: 'duet-verify', version: '0' });
  try {
    await withTimeout(client.connect(transport), 30000, 'starting the MCP server');
    const { tools } = await withTimeout(client.listTools(), 15000, 'listing tools');
    return tools.map((t) => t.name);
  } finally {
    await client.close().catch(() => {});
  }
}

const scriptOf = (args = []) => args.find((a) => /duet\.js$/.test(a));
const short = (p) => p.replace(os.homedir(), '~');

/** Check one side's MCP server definition: the script exists, it starts, it offers every configured ask_<peer>. */
async function checkServer(label, def, wanted) {
  if (!def?.command) return { status: 'fail', name: label, detail: 'no duet MCP server is configured', fix: REINSTALL };
  const script = scriptOf(def.args);
  if (script && !fs.existsSync(script)) {
    return { status: 'fail', name: label, detail: `it points to ${short(script)}, which does not exist (was the duet folder moved?)`, fix: `run "${REINSTALL}" from the duet folder where it is now` };
  }
  if (!fs.existsSync(def.command) && path.isAbsolute(def.command)) {
    return { status: 'fail', name: label, detail: `its Node.js (${short(def.command)}) does not exist any more`, fix: REINSTALL };
  }
  try {
    const tools = await toolsOf(def);
    const missing = wanted.find((tool) => !tools.includes(tool));
    if (missing) return { status: 'fail', name: label, detail: `it started but does not offer ${missing} (tools: ${tools.join(', ')})`, fix: REINSTALL };
    return { status: 'ok', name: label, detail: `starts and offers ${wanted[0]} and ${tools.length - 1} more tools` };
  } catch (e) {
    return { status: 'fail', name: label, detail: `it does not start: ${e.message.split('\n')[0]}`, fix: `run "${def.command} ${(def.args || []).join(' ')}" to see the error` };
  }
}

const APP_NAME = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude Code' };
const RESTART = {
  codex: 'open a new Codex conversation (older ones keep their server)',
  antigravity: 'restart duet in Antigravity\'s MCP servers, or restart the Antigravity app',
  claude: 'start a new Claude Code session (older ones keep their server)',
};
const startedAt = (ms) => new Date(ms).toLocaleString('en-US', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false });

/** Checks for app servers that need a restart (once), as verify results. */
export async function serversNeedingRestart() {
  const out = [];
  const shims = runningShims();
  const withShim = new Set(shims.map((s) => s.pid));
  const legacy = new Map();
  for (const p of duetServerProcesses()) if (!withShim.has(p.pid) && !legacy.has(p.side)) legacy.set(p.side, p);
  for (const [side, p] of legacy) {
    out.push({ status: 'warn', name: `${APP_NAME[side] || side}: restart duet once`, detail: `it runs a duet server from before automatic updates (started ${startedAt(p.started)}); after one restart, updates apply by themselves`, fix: RESTART[side] });
  }
  const hashes = {};
  for (const s of shims) {
    if (s.shim < SHIM_VERSION) {
      out.push({ status: 'warn', name: `${APP_NAME[s.side] || s.side}: restart duet`, detail: 'this update changed the part of duet that stays running in the app', fix: RESTART[s.side] });
      continue;
    }
    if (!s.served) continue;
    // A server still on an older version switches at the app's next duet call (and tells the app to
    // reload its tools then): nothing to do. Only an app that was told and did not reload needs a restart.
    if (s.version !== VERSION) continue;
    try { hashes[s.side] ??= (await describeTools(s.side)).hash; } catch { continue; }
    if (s.served !== hashes[s.side] && !out.some((o) => o.name.startsWith(`${APP_NAME[s.side] || s.side}:`))) {
      out.push({ status: 'warn', name: `${APP_NAME[s.side] || s.side}: new tool options not shown`, detail: 'duet\'s tools changed and duet asked this app to reload them, but it has not; calls already use the new version, only the new options are not visible', fix: RESTART[s.side] });
    }
  }
  return out;
}

export async function runChecks() {
  const checks = [];
  const add = (c) => { checks.push(c); return c; };
  const state = loadState();

  // Node.js
  const [maj, min] = process.versions.node.split('.').map(Number);
  add(maj > MIN_NODE[0] || (maj === MIN_NODE[0] && min >= MIN_NODE[1])
    ? { status: 'ok', name: 'Node.js', detail: process.versions.node }
    : { status: 'fail', name: 'Node.js', detail: `${process.versions.node} is too old`, fix: `install Node.js ${MIN_NODE.join('.')} or newer` });

  // duet's own database
  try { hub().countOpen('codex'); add({ status: 'ok', name: 'Task database', detail: short(paths.hubDb) }); } catch (e) {
    add({ status: 'fail', name: 'Task database', detail: `${short(paths.hubDb)}: ${e.message}`, fix: `check that ${short(paths.duetHome)} is writable` });
  }

  const selected = AGENTS.filter((a) => state.bridge[a]);
  const wanted = (agent) => peersOf(agent, selected).map((peer) => `ask_${peer}`);
  if (!selected.length) {
    add({ status: 'fail', name: 'duet', detail: 'not installed on either side yet', fix: REINSTALL });
  } else if (selected.length < 2) {
    add({ status: 'fail', name: 'duet', detail: 'only one agent is configured', fix: 'choose two or more agents with node bin/duet.js install --agents …' });
    return checks;
  }

  // Codex
  if (state.bridge.codex) {
    const cx = await codexInfo();
    add(cx.version
      ? { status: 'ok', name: 'Codex', detail: `${cx.version} (${short(cx.bin)})` }
      : { status: 'fail', name: 'Codex', detail: cx.error, fix: 'install Codex (the CLI, or the Codex / ChatGPT app), or set DUET_CODEX_BIN to its codex binary' });
    const cfg = readCodexConfig();
    if (!cfg.ok) add({ status: 'fail', name: 'Codex config', detail: cfg.error, fix: `fix ${short(paths.codexConfig)} by hand, then "${REINSTALL}"` });
    else add(await checkServer('Codex: duet MCP server', cfg.data.mcp_servers?.duet, wanted('codex')));
    const md = fs.existsSync(paths.codexAgentsMd) ? fs.readFileSync(paths.codexAgentsMd, 'utf8') : '';
    add(/## duet: .* bridge/.test(md)
      ? { status: 'ok', name: 'Codex: rules', detail: `${short(paths.codexAgentsMd)} tells Codex when to use duet` }
      : { status: 'warn', name: 'Codex: rules', detail: `${short(paths.codexAgentsMd)} has no duet block, so Codex may not think of duet on its own`, fix: REINSTALL });
  }

  // Antigravity
  if (state.bridge.antigravity) {
    let def = null;
    try { def = JSON.parse(fs.readFileSync(path.join(paths.agPluginDir, 'mcp_config.json'), 'utf8')).mcpServers?.bridge; } catch { /* missing */ }
    add(await checkServer('Antigravity: duet plugin', def, wanted('antigravity')));
    add(fs.existsSync(path.join(paths.agPluginDir, 'rules', 'duet-bridge.md'))
      ? { status: 'ok', name: 'Antigravity: rules', detail: 'the plugin tells Antigravity when to use duet' }
      : { status: 'warn', name: 'Antigravity: rules', detail: 'the plugin has no duet rule', fix: REINSTALL });
    const app = findApp();
    const agy = agyInstalled() ? await agyVersion() : null;
    if (app) {
      // duet drives the app through the local interface the app opens for its own client. It is not
      // a published API, so check that it still answers the way duet expects (an app update may change it).
      try {
        await rpc(app, 'ListProjects', {}, { timeoutMs: 10000 });
        const { models } = await appModels(app);
        if (!models.length) throw new Error('it lists no models');
        add({ status: 'ok', name: 'Antigravity app', detail: `running${app.version ? ` (${app.version})` : ''}; its local interface answers (${models.length} models), so tasks for Antigravity show up in it` });
      } catch (e) {
        add({ status: agy ? 'warn' : 'fail', name: 'Antigravity app', detail: `running${app.version ? ` (${app.version})` : ''}, but its local interface does not answer as duet expects (${e.message.split('\n')[0]}); an app update may have changed it${agy ? ', so tasks for Antigravity fall back to the agy CLI' : ''}`, fix: 'restart the Antigravity app; if it persists, report it at https://github.com/RealFoye/codex-antigravity-duet/issues' });
      }
    }
    else if (agy) add({ status: 'warn', name: 'Antigravity app', detail: `not running, so tasks for Antigravity use the agy CLI (${agy}) and do not show up in the app`, fix: 'open the Antigravity app' });
    else add({ status: 'warn', name: 'Antigravity app', detail: 'not running, and the agy CLI is not installed: tasks for Antigravity cannot run until one of them is there', fix: `open the Antigravity app (or install its CLI: ${AGY_INSTALL})` });
  }

  // Claude Code
  if (state.bridge.claude) {
    if (!claudeInstalled()) add({ status: 'fail', name: 'Claude Code', detail: `the claude command was not found (${claudeBin()})`, fix: 'install Claude Code, or set DUET_CLAUDE_BIN to it, or leave Claude out: node bin/duet.js install --agents codex,antigravity' });
    else {
      let def = null;
      try { def = JSON.parse(fs.readFileSync(paths.claudeJson, 'utf8')).mcpServers?.duet; } catch { /* missing */ }
      add(await checkServer('Claude Code: duet MCP server', def, wanted('claude')));
    }
  }

  // The duet servers the apps run. Since 0.7 they run every call with the current code, so an
  // update needs no restart; older ones, or a newer shim, do.
  for (const o of await serversNeedingRestart()) add(o);

  // Leftovers of cxag, duet's old name
  const oldHome = path.join(process.env.HOME || os.homedir(), '.cxag');
  const cfgText = state.bridge.codex ? readCodexConfig().text || '' : '';
  if (fs.existsSync(path.join(oldHome, 'state.json')) || /# >>> cxag managed block/.test(cfgText) || fs.existsSync(path.join(paths.agPluginsDir, 'cxag'))) {
    add({ status: 'warn', name: 'Old cxag setup', detail: 'cxag (duet\'s old name) is still set up next to duet', fix: `${REINSTALL} (it moves cxag over)` });
  }
  return checks;
}

export function formatChecks(checks) {
  const mark = { ok: 'OK  ', warn: 'WARN', fail: 'FAIL' };
  const lines = ['duet verify', ''];
  for (const c of checks) {
    lines.push(`  ${mark[c.status]}  ${c.name}: ${c.detail}`);
    if (c.fix && c.status !== 'ok') lines.push(`        Fix: ${c.fix}`);
  }
  const fails = checks.filter((c) => c.status === 'fail').length;
  const warns = checks.filter((c) => c.status === 'warn').length;
  lines.push('');
  if (fails) {
    lines.push(`Result: FAIL (${fails} problem${fails > 1 ? 's' : ''}${warns ? `, ${warns} warning${warns > 1 ? 's' : ''}` : ''}). Fix the lines marked FAIL and run "node bin/duet.js verify" again.`);
  } else {
    lines.push(`Result: PASS${warns ? ` (${warns} warning${warns > 1 ? 's' : ''})` : ''}`);
    lines.push('');
    const selected = installedAgents();
    const next = [];
    if (selected.includes('codex')) next.push('open a new Codex conversation');
    if (selected.includes('antigravity')) next.push('Antigravity loads the plugin by itself');
    if (selected.includes('claude')) next.push('start a new Claude Code session');
    lines.push(`Next: ${next.join('; ')}.`);
    const from = selected.includes('antigravity') ? 'antigravity' : 'codex';
    const to = selected.find((agent) => agent !== from);
    if (to) lines.push(`Then try, in ${APP_NAME[from]}: "Ask ${APP_NAME[to]} what this project does".`);
  }
  return { text: lines.join('\n'), fails, warns };
}
