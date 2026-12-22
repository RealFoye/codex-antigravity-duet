// `duet update` and updates without restarts: an app keeps its duet server running, a new
// version is pushed to the "GitHub" copy, `duet update` pulls it, and the app's next call already
// runs the new code. A temporary bare repository stands in for GitHub.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-update-'));
const HOME = path.join(TMP, 'home');
const DEV = path.join(TMP, 'dev'); // where new versions are made
const ORIGIN = path.join(TMP, 'origin.git'); // "GitHub"
const WORK = path.join(TMP, 'work'); // the user's copy
const sh = (cwd, cmd, ...args) => {
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', env: { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com' } });
  if (r.status !== 0) throw new Error(`${cmd} ${args.join(' ')}: ${r.stderr}`);
  return r.stdout;
};
const env = {
  ...process.env,
  HOME,
  DUET_CODEX_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'),
  DUET_AGY_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs'),
  DUET_CLAUDE_BIN: path.join(TMP, 'no-claude'),
  DUET_CAGE_BIN: path.join(TMP, 'no-cage'),
  DUET_AG_DAEMON_DIR: path.join(TMP, 'no-app'),
  DUET_SKIP_SERVER_CHECK: '1',
};
for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED', 'NODE_TEST_CONTEXT']) delete env[k];
const duet = (...args) => { const r = spawnSync(process.execPath, [path.join(WORK, 'bin', 'duet.js'), ...args], { cwd: WORK, env, encoding: 'utf8', timeout: 120000 }); return { out: `${r.stdout}${r.stderr}`, code: r.status }; };
const text = (r) => r.content.map((c) => c.text).join('\n');

/** Publish a change: edit files in DEV, commit, push to ORIGIN. */
function release(version, edits, note) {
  for (const [file, from, to] of edits) {
    const f = path.join(DEV, file);
    fs.writeFileSync(f, fs.readFileSync(f, 'utf8').replace(from, to));
  }
  const pkg = JSON.parse(fs.readFileSync(path.join(DEV, 'package.json'), 'utf8'));
  pkg.version = version;
  fs.writeFileSync(path.join(DEV, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  const log = fs.readFileSync(path.join(DEV, 'CHANGELOG.md'), 'utf8');
  fs.writeFileSync(path.join(DEV, 'CHANGELOG.md'), log.replace(/# Changelog \/ 更新日志\r?\n\r?\n/, `# Changelog / 更新日志\n\n## ${version} — 2026-12-31\n\n- **${note}.** More words.\n\n中文：略。\n\n`));
  sh(DEV, 'git', 'commit', '-qam', `release ${version}`);
  sh(DEV, 'git', 'push', '-q', 'origin', 'HEAD:main');
}

let client;
let listChanged = 0;

before(async () => {
  // "GitHub" with duet as it is now (what would be committed), and the user's clone of it.
  fs.mkdirSync(DEV, { recursive: true });
  if (fs.existsSync(path.join(ROOT, '.git'))) {
    const index = path.join(TMP, 'index');
    const gitEnv = { ...process.env, GIT_INDEX_FILE: index };
    spawnSync('git', ['read-tree', 'HEAD'], { cwd: ROOT, env: gitEnv });
    spawnSync('git', ['add', '-A'], { cwd: ROOT, env: gitEnv });
    const tree = spawnSync('git', ['write-tree'], { cwd: ROOT, env: gitEnv, encoding: 'utf8' }).stdout.trim();
    const tar = spawnSync('git', ['archive', '--format=tar', tree], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 }).stdout;
    spawnSync('tar', ['-x', '-C', DEV], { input: tar });
  } else {
    // A copy without git (a downloaded ZIP, or the clean-install check): take the files as they are.
    fs.cpSync(ROOT, DEV, { recursive: true, filter: (f) => !/(^|\/)(node_modules|\.git)(\/|$)/.test(path.relative(ROOT, f)) });
  }
  sh(DEV, 'git', 'init', '-q', '-b', 'main');
  sh(DEV, 'git', 'add', '-A');
  sh(DEV, 'git', 'commit', '-qm', 'duet');
  sh(TMP, 'git', 'clone', '-q', '--bare', DEV, ORIGIN);
  sh(DEV, 'git', 'remote', 'add', 'origin', ORIGIN);
  sh(TMP, 'git', 'clone', '-q', ORIGIN, WORK);
  fs.symlinkSync(path.join(ROOT, 'node_modules'), path.join(WORK, 'node_modules'), process.platform === 'win32' ? 'junction' : 'dir');
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  assert.equal(duet('install', '--agents', 'codex,antigravity').code, 0);

  // An app with duet running, as Codex would have it.
  client = new Client({ name: 'app', version: '0' });
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChanged += 1; });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(WORK, 'bin', 'duet.js'), 'mcp', '--as', 'codex'], env, stderr: 'pipe' }));
  await client.listTools();
});
after(async () => {
  await client?.close();
  fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('the duet server an app runs leaves a heartbeat, so verify can tell whether it needs a restart', () => {
  const beats = fs.readdirSync(path.join(HOME, '.duet', 'servers')).map((f) => JSON.parse(fs.readFileSync(path.join(HOME, '.duet', 'servers', f), 'utf8')));
  assert.equal(beats.length, 1);
  assert.equal(beats[0].side, 'codex');
  assert.equal(beats[0].shim, 3);
  assert.ok(beats[0].served, 'it records which tool list it gave the app');
  assert.doesNotMatch(duet('verify').out, /WARN.*restart/);
});

test('update --check says what a new version brings; update gets it, and the running app uses it at once', async () => {
  assert.match(duet('update', '--check').out, /duet is up to date/);
  release('9.9.0', [['src/status.js', "'Hub',", "'Hub (new version)',"]], 'Better status');
  const check = duet('update', '--check');
  assert.match(check.out, /An update is available: \d+\.\d+\.\d+ → 9\.9\.0 \(1 new commit\)[\s\S]*9\.9\.0 — 2026-12-31[\s\S]*- Better status[\s\S]*node bin\/duet\.js update/);
  assert.doesNotMatch(fs.readFileSync(path.join(WORK, 'src', 'status.js'), 'utf8'), /new version/, 'check changes nothing');

  const before = text(await client.callTool({ name: 'bridge_status', arguments: {} }));
  assert.match(before, /\nHub\n/);
  const up = duet('update');
  assert.equal(up.code, 0, up.out);
  assert.match(up.out, /Updated duet \d+\.\d+\.\d+ → 9\.9\.0\./);
  assert.match(up.out, /Result: PASS/, 'it installs and verifies with the new code');
  assert.match(up.out, /What changed:[\s\S]*Better status[\s\S]*No restart is needed/);
  // Same app, same server, no restart: the next call runs the new code.
  assert.match(text(await client.callTool({ name: 'bridge_status', arguments: {} })), /Hub \(new version\)/);
});

test('when the tools themselves change, the app is told to reload them', async () => {
  release('9.9.1', [['src/mcp.js', "title: 'Wait for a task',", "title: 'Wait for a task (new)',"]], 'New wording');
  assert.equal(duet('update').code, 0);
  await client.callTool({ name: 'task_list', arguments: {} });
  await new Promise((r) => setTimeout(r, 300));
  assert.ok(listChanged >= 1, 'tools/list_changed was sent');
  const tools = (await client.listTools()).tools;
  assert.equal(tools.find((t) => t.name === 'task_wait').title, 'Wait for a task (new)');
});

test('a copy with local changes, or its own commits, is not updated automatically', () => {
  release('9.9.2', [['README.md', 'duet', 'duet']], 'Nothing much');
  fs.appendFileSync(path.join(WORK, 'src', 'status.js'), '\n// my own change\n');
  const r = duet('update');
  assert.equal(r.code, 1);
  assert.match(r.out, /local changes to duet's files[\s\S]*src\/status\.js/);
  sh(WORK, 'git', 'checkout', '--', 'src/status.js');
  assert.equal(duet('update').code, 0);
});
