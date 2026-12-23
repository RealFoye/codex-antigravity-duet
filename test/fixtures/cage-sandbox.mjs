// Throwaway HOME, projects and fake executables for the Cage project-identity tests.
// Everything lives under the system temp folder; no real config, CLI or model is touched.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { replacePath } from '../../src/paths.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
export const CLI = path.join(ROOT, 'bin', 'duet.js');
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);

const made = [];
export function cleanUp() {
  for (const d of made) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
}

export const ACCOUNT = { id: 'acct-1', number: 1, name: 'work', label: 'work', source: 'managed', status: 'ready', enabled: true, email: 'one@example.com', organization: 'org' };

/** Cage 0.2.8's status answer for these projects: paths and groups, never an ID. */
export function realShape(groups, extra = {}) {
  const project_groups = groups.map((g) => (typeof g === 'string' ? { workspace: g, folders: [g] } : g))
    .map((g) => ({ name: g.name || path.basename(g.workspace), workspace: g.workspace, folders: g.folders || [g.workspace] }));
  return {
    version: '0.2.8',
    ready: true,
    vm_running: true,
    network_open: true,
    projects: [...new Set(project_groups.flatMap((g) => g.folders))],
    project_groups,
    accounts: [ACCOUNT],
    default_account: ACCOUNT.id,
    ...extra,
  };
}

export function sandbox(label, dirs = ['alpha', 'beta']) {
  // Cage reports physical paths, so the test projects need them too (macOS: /var is a link).
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `duet-${label}-`)));
  made.push(home);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');
  const dir = Object.fromEntries(dirs.map((d) => [d, path.join(home, 'projects', d)]));
  for (const d of Object.values(dir)) fs.mkdirSync(d, { recursive: true });
  const stateFile = path.join(home, 'fake-cage-state.json');
  const env = {
    ...process.env,
    HOME: home,
    DUET_HOME: path.join(home, '.duet'),
    DUET_CODEX_BIN: fixture('fake-codex.mjs'),
    DUET_AGY_BIN: fixture('fake-agy.mjs'),
    DUET_AG_DAEMON_DIR: path.join(home, 'no-app'),
    DUET_SKIP_SERVER_CHECK: '1',
    DUET_CLAUDE_BIN: fixture('trap-bin.mjs'),
    DUET_TRAP_LOG: path.join(home, 'native-claude-trap.log'),
    DUET_CAGE_BIN: fixture('fake-cage.mjs'),
    FAKE_CAGE_STATE: stateFile,
    FAKE_CAGE_LOG: path.join(home, 'cage-calls.log'),
  };
  for (const k of ['CODEX_HOME', 'DUET_DELEGATED', 'DUET_MAX_ROUNDS', 'DUET_QUOTA_STOP_PCT', 'CLAUDE_CAGE_CONFIG']) delete env[k];
  const cage = (state) => fs.writeFileSync(stateFile, JSON.stringify(state));
  const cli = (...args) => {
    const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 60000 });
    return { code: r.status, out: `${r.stdout || ''}${r.stderr || ''}` };
  };
  /** Claude launches so far: [{args, cwd}]. */
  const launches = () => (fs.existsSync(env.FAKE_CAGE_LOG) ? fs.readFileSync(env.FAKE_CAGE_LOG, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
    .filter((c) => c.args[0] === 'account' && c.args[1] === 'run');
  const nativeClaudeCalls = () => (fs.existsSync(env.DUET_TRAP_LOG) ? fs.readFileSync(env.DUET_TRAP_LOG, 'utf8').trim().split('\n').length : 0);
  /** duet set up for Cage, without going through `install`. */
  const useCage = () => {
    fs.mkdirSync(env.DUET_HOME, { recursive: true });
    fs.writeFileSync(path.join(env.DUET_HOME, 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeCode: { runtime: 'cage', cage: {} },
    }));
  };
  /** A session working in `projectDir`, while `selected` is the project selected in Cage's window. */
  const connect = async (projectDir, { selected = projectDir } = {}) => {
    const client = new Client({ name: 'test-client', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'cage-mcp', '--project-dir', selected], env, stderr: 'pipe' }));
    const call = async (name, args = {}) => {
      const r = await client.callTool({ name, arguments: { project: projectDir, ...(name.startsWith('ask_') ? { model: 'default' } : {}), ...args } });
      return { error: Boolean(r.isError), text: r.content.map((c) => c.text).join('\n') };
    };
    return { call, close: () => client.close() };
  };
  return { home, dir, env, cage, cli, launches, nativeClaudeCalls, useCage, connect };
}

export const taskId = (s) => s.match(/(?:Task|Started) (t_[0-9a-f]+)/)[1];
export const controlToken = (s) => s.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];

/**
 * Put a different folder at the same path, as deleting a project and cloning another there does.
 * Not while an agent is working in it: Windows does not allow that, and tries again for a moment
 * in case one that has just finished is still closing.
 */
export function replaceFolder(dir) {
  replacePath(dir, `${dir}-moved-away-${Date.now()}`);
  fs.mkdirSync(dir);
}
