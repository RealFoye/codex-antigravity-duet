// `duet status` and the bridge_status tool.
// Never launches any AI model; with `{ probe: false }` (`--no-probe`), never invokes
// external CLIs or local app RPCs either.
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { paths, codexBin } from './paths.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { agyBin, agyInstalled, agyVersion, AGY_INSTALL } from './agy.js';
import { describeChoice } from './models.js';
import { findApp, appModels, describeAgQuota } from './ag-app.js';
import { maxRounds } from './tasks.js';
import { claudeBin, claudeInstalled } from './agents.js';
import { loadState } from './state.js';
import { resolveClaudePolicy, antigravityClaudeAllowed } from './claude-policy.js';
import { describeCodexQuota, quotaStopPct, describeClaudeQuota } from './usage.js';

const execFileP = promisify(execFile);

async function claudeLines(state, { probe = true } = {}) {
  const policy = resolveClaudePolicy(state);
  const mark = (ok) => (ok ? 'OK ' : '-- ');

  if (policy.corrupt) {
    return [
      'Claude',
      `  -- Policy error: ${policy.corrupt}`,
      '     Claude routing is paused until the configuration is repaired; Codex and Antigravity (non-Claude) remain available.',
    ];
  }

  if (policy.effectiveRuntime === 'off') {
    return [
      'Claude',
      '  -- Runtime selected: off (Claude Code disabled; neither native Claude nor Cage is used)',
      '     Antigravity Claude provider: disabled',
    ];
  }

  if (policy.effectiveRuntime === 'cage') {
    const { inspectCage, cageEnvKey, cageConfigPath } = await import('./cage.js');
    const { inspectCagePlugin } = await import('./cage-plugin.js');
    const profile = policy.cage?.profile || null;
    const plug = inspectCagePlugin({ profile });
    const cage = probe ? inspectCage({ profile }) : null;
    const envKey = cage?.envKey || cageEnvKey(cageConfigPath(profile));
    const acct = cage?.accounts?.find((a) => policy.cage?.account && (a.id === policy.cage.account || a.name === policy.cage.account || a.number === policy.cage.account))
      || (cage?.accounts?.filter((a) => a.manualSelectable && a.autoAssignable).length === 1 ? cage.accounts.find((a) => a.manualSelectable && a.autoAssignable) : null);
    const scope = acct?.id ? `cage:${envKey}:${acct.id.toLowerCase().replace(/[^a-z0-9._-]+/g, '-')}` : null;
    const quota = scope ? describeClaudeQuota(null, scope) : null;
    return [
      'Claude',
      `  OK Runtime selected: Cage (isolated Linux environment${policy.cage?.account ? `, account: ${policy.cage.account}` : ''}${profile ? `, profile: ${profile}` : ''})`,
      probe
        ? `  ${mark(cage.ready)}Cage reachable: ${cage.ready ? `ready (cage ${cage.version || 'unknown'}, ${cage.projects.length} authorized shared project(s))` : cage.error || 'not reachable'}`
        : '  -- Cage reachable: not probed (--no-probe)',
      `  ${mark(plug.installed && plug.valid && plug.pointsToCurrentCli)}Reverse host plugin: ${plug.installed && plug.valid && plug.pointsToCurrentCli ? `registered (${plug.dir})` : plug.error || `not registered (${plug.dir})`}`,
      `  ${mark(Boolean(policy.cage?.verifiedAt))}Live communication verified: ${policy.cage?.verifiedAt ? `verified at ${policy.cage.verifiedAt}` : 'not verified yet'}`,
      '     Native host Claude: blocked (never probed or executed in Cage mode)',
      '     Antigravity Claude provider: disabled (Cage mode)',
      `     Model for tasks: ${describeChoice('claude')}`,
      `     Usage limits (Cage): ${quota || 'unknown (not reported yet for this Cage binding)'}; duet stops handing work to Claude at ${quotaStopPct()}%`,
    ];
  }

  if (policy.ambiguous) {
    return [
      'Claude',
      '  -- Runtime selected: unconfirmed (no explicit Claude Code runtime chosen yet; neither native Claude nor Cage was invoked)',
      `     Action required: ${policy.ambiguousReason}`,
    ];
  }

  // Only invoke native Claude CLI when native runtime is confirmed.
  if (policy.effectiveRuntime !== 'native') {
    const agNote = antigravityClaudeAllowed(state)
      ? ' (Claude Code not configured; Codex can still use Claude models inside Antigravity as an independent provider)'
      : ' (Claude Code not configured; Antigravity Claude provider is disabled)';
    return ['Claude', `  -- not set up${agNote}`];
  }

  // Native mode (explicit or migrated-explicit). Never probes Cage.
  const on = state.bridge.claude;
  const cl = probe ? await claudeInfo(state) : { version: null, mcp: readNativeClaudeMcp(), skippedProbe: true };
  if (!on && !cl.version && !cl.skippedProbe) {
    const agNote = antigravityClaudeAllowed(state)
      ? ' (Claude Code not found; Codex can still use Claude models inside Antigravity as an independent provider)'
      : ' (Claude Code not found; Antigravity Claude provider is disabled)';
    return ['Claude', `  -- not set up${agNote}`];
  }
  const agProvider = antigravityClaudeAllowed(state) ? 'enabled (independent provider, uses Antigravity quota)' : 'disabled';
  return [
    'Claude',
    `  ${mark(Boolean(policy.configuredRuntime === 'native' || on))}Runtime selected: native Claude Code`,
    probe
      ? `  ${mark(cl.version)}CLI: ${cl.version ? `${cl.version} (${claudeBin(state)})` : 'Claude Code (claude) not found'}`
      : `  -- CLI: not probed (--no-probe; configured path ${claudeBin(state) || 'none'})`,
    `  ${mark(cl.mcp)}duet MCP server in Claude Code (${paths.claudeJson})${on ? '' : ': not set up; add it with duet install --agents …,claude --claude-runtime native'}`,
    `     Antigravity Claude provider: ${agProvider}`,
    `     Model for tasks: ${describeChoice('claude')}`,
    `     Usage limits: ${describeClaudeQuota(null, 'native') || 'not reported yet (Claude Code reports them while it works on a task)'}; duet stops handing work to Claude at ${quotaStopPct()}%`,
  ];
}

function readNativeClaudeMcp() {
  try { return Boolean(JSON.parse(fs.readFileSync(paths.claudeJson, 'utf8')).mcpServers?.duet); } catch { return false; }
}

export async function codexInfo({ probe = true } = {}) {
  const bin = codexBin();
  let version = null;
  let error = null;
  if (probe) {
    try {
      const { stdout } = await execFileP(bin, ['--version'], { timeout: 8000 });
      version = stdout.trim();
    } catch (e) { error = e.code === 'ENOENT' ? `codex not found (${bin})` : e.message.split('\n')[0]; }
  } else {
    error = `not probed (--no-probe; path ${bin})`;
  }
  const cfg = readCodexConfig();
  return { bin, version, error, bridgeInstalled: Boolean(cfg.data?.mcp_servers?.duet), configError: cfg.ok ? null : cfg.error };
}

export async function antigravityInfo({ probe = true } = {}) {
  const installed = agyInstalled();
  return {
    cliInstalled: installed,
    cliVersion: probe && installed ? await agyVersion() : null,
    pluginInstalled: fs.existsSync(path.join(paths.agPluginDir, 'plugin.json')),
    app: probe ? findApp() : null,
  };
}

/**
 * Inspect native Claude CLI. Strictly respects Claude policy: returns empty without
 * invoking native `claude` or reading `~/.claude.json` unless `effectiveRuntime === 'native'`
 * is confirmed (never runs in `cage`, `off`, corrupted, or unconfirmed states).
 */
export async function claudeInfo(state = loadState()) {
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt || policy.ambiguous || policy.effectiveRuntime !== 'native') {
    return { version: null, mcp: false };
  }
  if (!claudeInstalled(state)) return { version: null, mcp: false };
  let version = null;
  const bin = claudeBin(state);
  if (bin) {
    try { version = (await execFileP(bin, ['--version'], { timeout: 8000 })).stdout.trim(); } catch { /* did not run */ }
  }
  return { version, mcp: readNativeClaudeMcp() };
}

export async function statusReport({ me, probe = true } = {}) {
  const { serversNeedingRestart } = await import('./verify.js');
  const state = loadState();
  const [cx, ag] = await Promise.all([codexInfo({ probe }), antigravityInfo({ probe })]);
  const h = hub();
  let agQuota = null;
  if (probe && ag.app) { try { agQuota = describeAgQuota(await appModels(ag.app)); } catch { /* not known */ } }
  const mark = (ok) => (ok ? 'OK ' : '-- ');
  const lines = [
    'Codex',
    `  ${mark(cx.version)}CLI: ${cx.version ? `${cx.version} (${cx.bin})` : cx.error}`,
    `  ${mark(cx.bridgeInstalled)}duet MCP server in ${paths.codexConfig}${cx.configError ? ` (${cx.configError})` : ''}`,
    `     Model for tasks: ${describeChoice('codex')}`,
    `     Usage limits: ${describeCodexQuota() || 'not reported yet (Codex reports them while it works on a task)'}; duet stops handing work to Codex at ${quotaStopPct()}%`,
    'Antigravity',
    probe
      ? `  ${mark(ag.app)}App: ${ag.app ? `running${ag.app.version ? ` (${ag.app.version})` : ''}; tasks for Antigravity run in the app, in the project of their folder` : 'not running; tasks for Antigravity use the agy CLI and do not show up in the app'}`
      : '  -- App: not probed (--no-probe)',
    probe
      ? `  ${mark(ag.cliVersion)}CLI (agy): ${ag.cliVersion ? `${ag.cliVersion} (${agyBin()})` : ag.cliInstalled ? `found at ${agyBin()} but did not run` : `not installed. Install: ${AGY_INSTALL} — then run \`agy\` once to sign in`}`
      : `  -- CLI (agy): not probed (--no-probe; ${ag.cliInstalled ? `found at ${agyBin()}` : 'not installed'})`,
    `  ${mark(ag.pluginInstalled)}duet plugin in ${paths.agPluginDir}`,
    `     Model for tasks: ${describeChoice('antigravity')}`,
    ...(agQuota ? [`     Quota in the app: ${agQuota}`] : []),
    ...(await claudeLines(state, { probe })),
    'Hub',
    `  Tasks open for Codex: ${h.countOpen('codex')}, for Antigravity: ${h.countOpen('antigravity')}, for Claude: ${h.countOpen('claude')}`,
    `  Round limit: ${maxRounds()} rounds per conversation, then the agents stop and ask you (duet rounds <N> to change)`,
    `  Unread messages for Codex: ${h.unreadCount('codex')}, for Antigravity: ${h.unreadCount('antigravity')}`,
    `  Database: ${paths.hubDb}`,
  ];
  if (probe) {
    for (const o of await serversNeedingRestart()) lines.push(`  -- ${o.name}: ${o.detail}; ${o.fix}`);
  }
  if (me) lines.unshift(`You are: ${me}`);
  return lines.join('\n');
}
