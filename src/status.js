// `duet status` and the bridge_status tool.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { paths, codexBin, outdatedServers } from './paths.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { agyBin, agyInstalled, agyVersion, AGY_INSTALL } from './agy.js';
import { describeChoice } from './models.js';
import { findApp, appModels, describeAgQuota } from './ag-app.js';
import { maxRounds } from './tasks.js';
import { describeCodexQuota, quotaStopPct } from './usage.js';

const execFileP = promisify(execFile);

export async function codexInfo() {
  const bin = codexBin();
  let version = null;
  let error = null;
  try {
    const { stdout } = await execFileP(bin, ['--version'], { timeout: 8000 });
    version = stdout.trim();
  } catch (e) { error = e.code === 'ENOENT' ? `codex not found (${bin})` : e.message.split('\n')[0]; }
  const cfg = readCodexConfig();
  return { bin, version, error, bridgeInstalled: Boolean(cfg.data?.mcp_servers?.duet), configError: cfg.ok ? null : cfg.error };
}

export async function antigravityInfo() {
  const installed = agyInstalled();
  return {
    cliInstalled: installed,
    cliVersion: installed ? await agyVersion() : null,
    pluginInstalled: fs.existsSync(path.join(paths.agPluginDir, 'plugin.json')),
    app: findApp(),
  };
}

export async function statusReport({ me } = {}) {
  const [cx, ag] = await Promise.all([codexInfo(), antigravityInfo()]);
  const h = hub();
  let agQuota = null;
  if (ag.app) { try { agQuota = describeAgQuota(await appModels(ag.app)); } catch { /* not known */ } }
  const mark = (ok) => (ok ? 'OK ' : '-- ');
  const lines = [
    'Codex',
    `  ${mark(cx.version)}CLI: ${cx.version ? `${cx.version} (${cx.bin})` : cx.error}`,
    `  ${mark(cx.bridgeInstalled)}duet MCP server in ${paths.codexConfig}${cx.configError ? ` (${cx.configError})` : ''}`,
    `     Model for tasks: ${describeChoice('codex')}`,
    `     Usage limits: ${describeCodexQuota() || 'not reported yet (Codex reports them while it works on a task)'}; duet stops handing work to Codex at ${quotaStopPct()}%`,
    'Antigravity',
    `  ${mark(ag.app)}App: ${ag.app ? `running${ag.app.version ? ` (${ag.app.version})` : ''}; tasks for Antigravity run in the app, in the project of their folder` : 'not running; tasks for Antigravity use the agy CLI and do not show up in the app'}`,
    `  ${mark(ag.cliVersion)}CLI (agy): ${ag.cliVersion ? `${ag.cliVersion} (${agyBin()})` : ag.cliInstalled ? `found at ${agyBin()} but did not run` : `not installed. Install: ${AGY_INSTALL} — then run \`agy\` once to sign in`}`,
    `  ${mark(ag.pluginInstalled)}duet plugin in ${paths.agPluginDir}`,
    `     Model for tasks: ${describeChoice('antigravity')}`,
    ...(agQuota ? [`     Quota in the app: ${agQuota}`] : []),
    'Hub',
    `  Tasks open for Codex: ${h.countOpen('codex')}, for Antigravity: ${h.countOpen('antigravity')}`,
    `  Round limit: ${maxRounds()} rounds per conversation, then the agents stop and ask you (duet rounds <N> to change)`,
    `  Unread messages for Codex: ${h.unreadCount('codex')}, for Antigravity: ${h.unreadCount('antigravity')}`,
    `  Database: ${paths.hubDb}`,
  ];
  for (const o of outdatedServers()) lines.push(`  -- ${o.side === 'codex' ? 'Codex' : 'Antigravity'} is still running duet from before the last update; ${o.side === 'codex' ? 'open a new Codex conversation' : 'restart duet in its MCP servers (or the app)'}`);
  if (me) lines.unshift(`You are: ${me}`);
  return lines.join('\n');
}
