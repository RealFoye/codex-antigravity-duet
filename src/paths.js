// Every filesystem location duet touches, in one place.
// All of them follow $HOME, so tests can point HOME at a temp dir.
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const home = () => process.env.HOME || os.homedir();

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'duet.js');

/**
 * duet MCP servers that started before duet's code last changed: an app keeps running the
 * old version until it restarts the server. [{side, pid, started}] (empty if `ps` is unavailable).
 */
/** Every duet MCP server process running now: [{side, pid, started}]. */
export const duetServerProcesses = () => (process.env.DUET_SKIP_SERVER_CHECK === '1' ? [] : outdatedServers(Number.MAX_SAFE_INTEGER));

export function outdatedServers(changedAt = null) {
  if (process.env.DUET_SKIP_SERVER_CHECK === '1' && changedAt === null) return []; // tests: ignore servers running on this machine
  let out = '';
  try { out = execFileSync('ps', ['-axo', 'pid=,lstart=,command='], { encoding: 'utf8', timeout: 5000 }); } catch { return []; }
  let newest = changedAt ?? 0;
  if (changedAt === null) {
    for (const dir of ['src', 'bin']) {
      for (const f of fs.readdirSync(path.join(PROJECT_ROOT, dir))) newest = Math.max(newest, fs.statSync(path.join(PROJECT_ROOT, dir, f)).mtimeMs);
    }
  }
  const found = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
    if (!m || !m[3].includes(CLI_PATH) || !/\smcp\s+--as\s+(\S+)/.test(m[3])) continue;
    const started = Date.parse(m[2].replace(/\s+/g, ' '));
    if (started && started < newest - 1000) found.push({ side: /--as\s+(\S+)/.exec(m[3])[1], pid: Number(m[1]), started });
  }
  return found;
}

export const paths = {
  // duet's own state
  get duetHome() { return process.env.DUET_HOME || path.join(home(), '.duet'); },
  get hubDb() { return path.join(this.duetHome, 'hub.db'); },
  get jobsDir() { return path.join(this.duetHome, 'jobs'); },
  get backupsDir() { return path.join(this.duetHome, 'backups'); },
  get stateFile() { return path.join(this.duetHome, 'state.json'); },
  get cageActiveDir() { return path.join(this.duetHome, 'cage-active'); },

  // Claude Cage (user-level profile; only read when Cage runtime is selected or inspected)
  get cageConfig() { return process.env.CLAUDE_CAGE_CONFIG || path.join(home(), '.claude-cage', 'config.json'); },
  get cageHome() { return path.dirname(this.cageConfig); },
  get cagePluginsDir() { return path.join(this.cageHome, 'plugins'); },
  get cagePluginDir() { return path.join(this.cagePluginsDir, 'duet-host-bridge'); },

  // Codex
  get codexHome() { return process.env.CODEX_HOME || path.join(home(), '.codex'); },
  get codexConfig() { return path.join(this.codexHome, 'config.toml'); },
  get codexSkills() { return path.join(this.codexHome, 'skills'); },
  get codexPrompts() { return path.join(this.codexHome, 'prompts'); },
  get codexAgentsMd() { return path.join(this.codexHome, 'AGENTS.md'); },

  // Antigravity (global customizations live in ~/.gemini/config)
  get geminiHome() { return path.join(home(), '.gemini'); },
  get agConfigDir() { return path.join(this.geminiHome, 'config'); },
  get agMcpConfig() { return path.join(this.agConfigDir, 'mcp_config.json'); },
  get agSkills() { return path.join(this.agConfigDir, 'skills'); },
  get agPluginsDir() { return path.join(this.agConfigDir, 'plugins'); },
  get agPluginDir() { return path.join(this.agPluginsDir, 'duet'); },
  get agProjectsDir() { return path.join(this.agConfigDir, 'projects'); },
  get agRuleFiles() {
    return [
      path.join(this.agConfigDir, 'AGENTS.md'),
      path.join(this.agConfigDir, 'GEMINI.md'),
      path.join(this.geminiHome, 'GEMINI.md'),
    ];
  },
  get claudeJson() { return path.join(home(), '.claude.json'); },
  get agDaemonDir() { return path.join(this.geminiHome, 'antigravity', 'daemon'); },
  agentapiExe: '/Applications/Antigravity.app/Contents/Resources/bin/language_server',
};

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/** Find an executable on PATH (no shell). */
export function which(name) {
  for (const dir of (process.env.PATH || '').split(path.delimiter)) {
    if (!dir) continue;
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch { /* keep looking */ }
  }
  return null;
}

// CLIs bundled in the desktop apps. The ChatGPT app's copy is what its Codex uses and is
// usually the newest; the model catalog depends on the client version, so newest wins.
const codexAppBins = () => (process.env.DUET_CODEX_APP_BIN ? [process.env.DUET_CODEX_APP_BIN] : [
  '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
  '/Applications/Codex.app/Contents/Resources/codex',
]);
let codexBinCache;

function codexVersion(bin) {
  try {
    const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
    const m = out.match(/(\d+)\.(\d+)\.(\d+)/);
    return m ? m.slice(1).map(Number) : null;
  } catch { return null; }
}

const newer = (a, b) => { for (let i = 0; i < 3; i++) if (a[i] !== b[i]) return a[i] > b[i]; return false; };

/**
 * The codex binary to run: DUET_CODEX_BIN if set, otherwise the newest of the
 * CLI on PATH and the one bundled in Codex.app (the standalone CLI often lags
 * the app, and new models refuse old CLIs).
 */
export function codexBin() {
  if (process.env.DUET_CODEX_BIN) return process.env.DUET_CODEX_BIN;
  if (codexBinCache) return codexBinCache;
  const candidates = [...new Set([which('codex'), path.join(home(), '.local', 'bin', 'codex'), ...codexAppBins()])]
    .filter((p) => p && fs.existsSync(p))
    .map((p) => ({ p, v: codexVersion(p) }))
    .filter((c) => c.v);
  candidates.sort((a, b) => (newer(a.v, b.v) ? -1 : newer(b.v, a.v) ? 1 : 0));
  codexBinCache = candidates[0]?.p || which('codex') || 'codex';
  return codexBinCache;
}

/** A stable node path for MCP configs: prefer the PATH shim over a versioned install dir. */
export function nodeBin() {
  return which('node') || process.execPath;
}
