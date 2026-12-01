// `cxag status` and the bridge_status tool.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { paths, codexBin } from './paths.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { agyBin, agyInstalled, agyVersion, AGY_INSTALL } from './agy.js';
import { describeChoice } from './models.js';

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
  return { bin, version, error, bridgeInstalled: Boolean(cfg.data?.mcp_servers?.cxag), configError: cfg.ok ? null : cfg.error };
}

export async function antigravityInfo() {
  const installed = agyInstalled();
  return {
    cliInstalled: installed,
    cliVersion: installed ? await agyVersion() : null,
    pluginInstalled: fs.existsSync(path.join(paths.agPluginDir, 'plugin.json')),
  };
}

export async function statusReport({ me } = {}) {
  const [cx, ag] = await Promise.all([codexInfo(), antigravityInfo()]);
  const h = hub();
  const mark = (ok) => (ok ? 'OK ' : '-- ');
  const lines = [
    'Codex',
    `  ${mark(cx.version)}CLI: ${cx.version ? `${cx.version} (${cx.bin})` : cx.error}`,
    `  ${mark(cx.bridgeInstalled)}cxag MCP server in ${paths.codexConfig}${cx.configError ? ` (${cx.configError})` : ''}`,
    `     Model for tasks: ${describeChoice('codex')}`,
    'Antigravity',
    `  ${mark(ag.cliVersion)}CLI (agy): ${ag.cliVersion ? `${ag.cliVersion} (${agyBin()})` : ag.cliInstalled ? `found at ${agyBin()} but did not run` : `not installed. Install: ${AGY_INSTALL} — then run \`agy\` once to sign in`}`,
    `  ${mark(ag.pluginInstalled)}cxag plugin in ${paths.agPluginDir}`,
    `     Model for tasks: ${describeChoice('antigravity')}`,
    'Hub',
    `  Tasks open for Codex: ${h.countOpen('codex')}, for Antigravity: ${h.countOpen('antigravity')}`,
    `  Unread messages for Codex: ${h.unreadCount('codex')}, for Antigravity: ${h.unreadCount('antigravity')}`,
    `  Database: ${paths.hubDb}`,
  ];
  if (me) lines.unshift(`You are: ${me}`);
  return lines.join('\n');
}
