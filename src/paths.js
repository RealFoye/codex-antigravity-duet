// Every filesystem location duet touches, plus cross-platform executable lookup,
// safe `.cmd` / `.mjs` launching, path comparison, and process-tree termination.
// All paths follow $HOME first (so tests can isolate with a temp HOME), then
// USERPROFILE / os.homedir().
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';

const execFileP = promisify(execFile);

export const IS_WIN = process.platform === 'win32';
export const home = () => process.env.HOME || (IS_WIN ? process.env.USERPROFILE : '') || os.homedir();

export const PROJECT_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI_PATH = path.join(PROJECT_ROOT, 'bin', 'duet.js');

export function realpathNative(p) {
  try { return (fs.realpathSync.native || fs.realpathSync)(p); } catch { return path.resolve(p); }
}

/** Normalize a path for equality / containment checks (case-insensitive on Windows). */
export function normPath(p) {
  const r = path.resolve(realpathNative(p));
  return IS_WIN ? r.toLowerCase() : r;
}

export const samePath = (a, b) => Boolean(a && b && normPath(a) === normPath(b));

export function pathInside(dir, root) {
  if (!dir || !root) return false;
  const d = normPath(dir);
  const r = normPath(root);
  return d === r || d.startsWith(r.endsWith(path.sep) ? r : r + path.sep);
}

/**
 * Unwrap a standard npm `cmd-shim` `.cmd` wrapper into `[nodeExe, ...flags, scriptPath]`,
 * avoiding `cmd.exe` quoting/newline limits and shell injection completely.
 * Returns null if the `.cmd` file is not a recognizable npm Node shim.
 */
export function unwrapNpmCmdShim(cmdFile, { nodeExe = process.execPath } = {}) {
  let text;
  try { text = fs.readFileSync(cmdFile, 'utf8'); } catch { return null; }
  if (!/SET\s+dp0=%~dp0/i.test(text)) return null;
  // Standard npm cmd-shim final line: `"%_prog%"  "%dp0%\node_modules\...\cli.js" %*`
  const m = /"%_prog%"\s+([^\r\n]+?)\s+%\*/i.exec(text);
  if (!m) return null;
  const rawTokens = m[1].match(/"[^"]*"|\S+/g);
  if (!rawTokens?.length) return null;
  const dir = path.dirname(cmdFile);
  const resolved = [];
  let scriptFound = false;
  for (const tok of rawTokens) {
    const clean = tok.replace(/^"|"$/g, '');
    if (/^%dp0%[\\/]/i.test(clean)) {
      const rel = clean.slice(6).replace(/[\\/]+/g, path.sep);
      const target = path.resolve(dir, rel);
      if (!/\.(mjs|cjs|js)$/i.test(target) || !fs.existsSync(target)) return null;
      resolved.push(target);
      scriptFound = true;
    } else if (/^-[A-Za-z0-9._=-]+$/.test(clean)) {
      resolved.push(clean);
    } else {
      return null;
    }
  }
  return scriptFound ? { cmd: nodeExe, prefixArgs: resolved } : null;
}

/** Escape one argument for Windows `cmd.exe /d /s /c` with `windowsVerbatimArguments: true`. */
export function quoteCmdArg(arg) {
  const s = String(arg);
  if (/[\r\n\0]/.test(s)) {
    throw new Error('Cannot pass newline or NUL byte directly to a Windows .cmd/.bat wrapper; use a native .exe or Node entrypoint.');
  }
  const quoted = `"${s.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"`;
  return quoted.replace(/[()%!^"<>&|]/g, '^$&');
}

/** Build a `cmd.exe /d /s /c` command string for a `.cmd` / `.bat` file. */
export function buildCmdLine(bin, args = []) {
  return `"${quoteCmdArg(bin)}${args.length ? ' ' + args.map(quoteCmdArg).join(' ') : ''}"`;
}

/**
 * Resolve a binary + argv for safe cross-platform execution without a shell when possible.
 * - On POSIX: runs `bin` directly.
 * - On Windows:
 *   - Resolves bare command names (e.g. `npm`, `codex`) via `which()`.
 *   - Runs `.mjs` / `.cjs` / `.js` scripts directly via `process.execPath` (handles shebang scripts in tests).
 *   - Unwraps standard npm `.cmd` shims directly to `node <script.js>` (no `cmd.exe`, preserves multiline args).
 *   - Falls back to `cmd.exe /d /s /c` with `windowsVerbatimArguments: true` for generic `.cmd`/`.bat` files.
 */
export function resolveExec(bin, args = [], { platform = process.platform, nodeExe = process.execPath } = {}) {
  if (platform !== 'win32') return { cmd: bin, args, opts: {} };
  let target = String(bin || '');
  if (target && !/[\\/]/.test(target) && !/^[A-Za-z]:/.test(target)) {
    target = which(target) || target;
  }
  if (/\.(mjs|cjs|js)$/i.test(target)) {
    return { cmd: nodeExe, args: [target, ...args], opts: { windowsHide: true } };
  }
  if (/\.(cmd|bat)$/i.test(target)) {
    const unwrapped = unwrapNpmCmdShim(target, { nodeExe });
    if (unwrapped) {
      return { cmd: unwrapped.cmd, args: [...unwrapped.prefixArgs, ...args], opts: { windowsHide: true } };
    }
    return {
      cmd: process.env.ComSpec || 'cmd.exe',
      args: ['/d', '/s', '/c', buildCmdLine(target, args)],
      opts: { windowsVerbatimArguments: true, windowsHide: true },
    };
  }
  return { cmd: target, args, opts: { windowsHide: true } };
}

export function spawnCmd(bin, args = [], options = {}) {
  const r = resolveExec(bin, args);
  return spawn(r.cmd, r.args, { ...r.opts, ...options });
}

export function spawnCmdSync(bin, args = [], options = {}) {
  const r = resolveExec(bin, args);
  return spawnSync(r.cmd, r.args, { ...r.opts, ...options });
}

export function execCmdSync(bin, args = [], options = {}) {
  const r = resolveExec(bin, args);
  return execFileSync(r.cmd, r.args, { ...r.opts, ...options });
}

export function execCmd(bin, args = [], options = {}) {
  const r = resolveExec(bin, args);
  return execFileP(r.cmd, r.args, { ...r.opts, ...options });
}

/** A folder as Git Bash writes it (/c/Users/me), as a Windows path; anything else, and any path elsewhere, stays as it is. */
export function hostPath(p, platform = process.platform) {
  if (platform !== 'win32' || typeof p !== 'string') return p;
  return p.replace(/^\/([a-z])(?=\/|$)/i, (_, drive) => `${drive.toUpperCase()}:`).replace(/^([A-Z]:)$/, '$1/');
}

/**
 * Put the finished file or folder `tmp` in the place of `dest`. Windows refuses that for a moment
 * while another program (an app reading its config, a virus scanner) has it open, so try again there.
 */
export function replacePath(tmp, dest, { platform = process.platform, rename = fs.renameSync } = {}) {
  for (let wait = 10; ; wait *= 2) {
    try { rename(tmp, dest); return; } catch (e) {
      if (platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(e.code) || wait > 640) throw e;
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
  }
}

/** Terminate a process (and on Windows its entire child tree). */
export function stopProcessTree(pid, { forceAfterMs = 1500 } = {}) {
  if (!pid) return;
  if (IS_WIN) {
    const r = spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true, timeout: 5000 });
    if (r.status !== 0) {
      try { process.kill(pid); } catch { /* already gone */ }
    }
    return;
  }
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  if (forceAfterMs > 0) {
    setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }, forceAfterMs).unref();
  }
}

/**
 * duet MCP servers that started before duet's code last changed: an app keeps running the
 * old version until it restarts the server. [{side, pid, started}] (empty if process lookup is unavailable).
 */
/** Every duet MCP server process running now: [{side, pid, started}]. */
export const duetServerProcesses = () => (process.env.DUET_SKIP_SERVER_CHECK === '1' ? [] : outdatedServers(Number.MAX_SAFE_INTEGER));

function parseWinDate(val) {
  if (!val) return NaN;
  const ms = /\/Date\((\d+)\)\//.exec(String(val));
  if (ms) return Number(ms[1]);
  return Date.parse(String(val));
}

function listProcesses() {
  if (IS_WIN) {
    try {
      const ps = 'Get-CimInstance Win32_Process -Filter "Name=\'node.exe\'" | Select-Object ProcessId,CreationDate,CommandLine | ConvertTo-Json -Compress';
      const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps], { encoding: 'utf8', timeout: 8000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (!out) return [];
      const parsed = JSON.parse(out);
      const rows = Array.isArray(parsed) ? parsed : [parsed];
      return rows
        .map((r) => ({ pid: Number(r.ProcessId), started: parseWinDate(r.CreationDate), cmd: String(r.CommandLine || '') }))
        .filter((r) => r.pid && Number.isFinite(r.started) && r.cmd);
    } catch {
      return [];
    }
  }
  let out = '';
  try { out = execFileSync('ps', ['-axo', 'pid=,lstart=,command='], { encoding: 'utf8', timeout: 5000 }); } catch { return []; }
  const found = [];
  for (const line of out.split('\n')) {
    const m = /^\s*(\d+)\s+(\w{3}\s+\w{3}\s+\d+\s+\d\d:\d\d:\d\d\s+\d{4})\s+(.*)$/.exec(line);
    if (!m) continue;
    const started = Date.parse(m[2].replace(/\s+/g, ' '));
    if (started) found.push({ pid: Number(m[1]), started, cmd: m[3] });
  }
  return found;
}

export function outdatedServers(changedAt = null) {
  if (process.env.DUET_SKIP_SERVER_CHECK === '1' && changedAt === null) return []; // tests: ignore servers running on this machine
  let newest = changedAt ?? 0;
  if (changedAt === null) {
    for (const dir of ['src', 'bin']) {
      for (const f of fs.readdirSync(path.join(PROJECT_ROOT, dir))) newest = Math.max(newest, fs.statSync(path.join(PROJECT_ROOT, dir, f)).mtimeMs);
    }
  }
  const needle = IS_WIN ? CLI_PATH.toLowerCase() : CLI_PATH;
  const found = [];
  for (const proc of listProcesses()) {
    const hay = IS_WIN ? proc.cmd.toLowerCase() : proc.cmd;
    if (!hay.includes(needle) || !/\smcp\s+--as\s+(\S+)/.test(proc.cmd)) continue;
    if (proc.started < newest - 1000) found.push({ side: /--as\s+(\S+)/.exec(proc.cmd)[1], pid: proc.pid, started: proc.started });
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

/** Find an executable on PATH (no shell). On Windows checks PATHEXT (.exe/.cmd/.bat/.com) first. */
export function which(name, { platform = process.platform, env = process.env } = {}) {
  const pathVal = env.PATH || env.Path || '';
  const dirs = pathVal.split(platform === 'win32' ? ';' : ':').filter(Boolean);
  if (platform === 'win32') {
    const hasExt = Boolean(path.extname(name));
    const pathext = (env.PATHEXT || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean);
    const suffixes = hasExt ? [''] : [...pathext.map((e) => e.toLowerCase()), ...pathext];
    const uniqueSuffixes = [...new Set(suffixes)];
    for (const dir of dirs) {
      for (const ext of uniqueSuffixes) {
        const p = path.join(dir, name + ext);
        try {
          if (fs.statSync(p).isFile()) return p;
        } catch { /* keep looking */ }
      }
    }
    return null;
  }
  for (const dir of dirs) {
    const p = path.join(dir, name);
    try {
      fs.accessSync(p, fs.constants.X_OK);
      if (fs.statSync(p).isFile()) return p;
    } catch { /* keep looking */ }
  }
  return null;
}

// CLIs bundled in desktop apps. On macOS the ChatGPT / Codex app often ships a newer CLI
// than standalone installs; on Windows we also check common per-user app/npm locations.
const codexAppBins = () => {
  if (process.env.DUET_CODEX_APP_BIN) return [process.env.DUET_CODEX_APP_BIN];
  if (IS_WIN) {
    return [
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Codex', 'resources', 'codex.exe') : '',
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'codex.cmd') : '',
    ].filter(Boolean);
  }
  return [
    '/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex',
    '/Applications/Codex.app/Contents/Resources/codex',
  ];
};
let codexBinCache;

function codexVersion(bin) {
  try {
    const out = execCmdSync(bin, ['--version'], { encoding: 'utf8', timeout: 8000, stdio: ['ignore', 'pipe', 'ignore'] });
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
  const localCand = path.join(home(), '.local', 'bin', IS_WIN ? 'codex.exe' : 'codex');
  const candidates = [...new Set([which('codex'), localCand, ...codexAppBins()])]
    .filter((p) => p && fs.existsSync(p))
    .map((p) => ({ p, v: codexVersion(p) }))
    .filter((c) => c.v);
  candidates.sort((a, b) => (newer(a.v, b.v) ? -1 : newer(b.v, a.v) ? 1 : 0));
  codexBinCache = candidates[0]?.p || which('codex') || 'codex';
  return codexBinCache;
}

/** A stable node path for MCP configs: prefer the PATH shim (real .exe on Windows) over a versioned install dir. */
export function nodeBin() {
  const found = which('node');
  if (IS_WIN) return (found && /\.exe$/i.test(found)) ? found : process.execPath;
  return found || process.execPath;
}
