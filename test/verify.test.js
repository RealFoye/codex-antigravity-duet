// `duet verify` is what an installing agent runs last: it must say PASS only when both apps
// can really start duet, and say what to fix otherwise.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-verify-'));
const DAEMON = path.join(HOME, 'ag-daemon');
const env = {
  ...process.env,
  HOME,
  DUET_CODEX_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'),
  DUET_AGY_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs'),
  DUET_AG_DAEMON_DIR: DAEMON,
  DUET_CLAUDE_BIN: path.join(HOME, 'no-claude'),
  DUET_CAGE_BIN: path.join(HOME, 'no-cage'),
  DUET_SKIP_SERVER_CHECK: '1', // duet servers the apps on this machine run are not this test's
};
for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED']) delete env[k];
fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');

/** Run `duet <args>` and return {out, code}, without throwing on a non-zero exit. */
const run = (...args) => {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 90000 });
  return { out: r.stdout + r.stderr, code: r.status };
};
let app;
after(() => { app?.kill(); fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

test('verify fails before install and says how to fix it', () => {
  const { out, code } = run('verify');
  assert.equal(code, 1);
  assert.match(out, /FAIL  duet: not installed on either side yet\n\s+Fix: node bin\/duet\.js install/);
  assert.match(out, /Result: FAIL/);
});

test('after install, verify starts duet the way both apps will and passes', () => {
  run('install');
  const { out, code } = run('verify');
  assert.equal(code, 0, out);
  assert.match(out, /OK    Codex: duet MCP server: starts and offers ask_antigravity and \d+ more tools/);
  assert.match(out, /OK    Antigravity: duet plugin: starts and offers ask_codex and \d+ more tools/);
  assert.match(out, /OK    Codex: rules/);
  assert.match(out, /WARN  Antigravity app: not running, so tasks for Antigravity use the agy CLI/);
  assert.match(out, /Result: PASS \(1 warning\)/);
  assert.match(out, /Next: open a new Codex conversation/);
});

test('with the app running, verify checks that its local interface still answers', async () => {
  const projects = path.join(HOME, '.gemini', 'config', 'projects');
  fs.mkdirSync(projects, { recursive: true });
  app = spawn(process.execPath, [path.join(ROOT, 'test', 'fixtures', 'fake-ag-app.mjs'), DAEMON, projects], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve) => app.stdout.on('data', (c) => { if (String(c).includes('READY')) resolve(); }));
  const ok = run('verify');
  assert.match(ok.out, /OK    Antigravity app: running \(fake-app\); its local interface answers \(4 models\)/);
  assert.match(ok.out, /Result: PASS\n/);
  app.kill();
  app = null;

  // A live app whose interface no longer answers (e.g. changed by an update): agy takes over, so only a warning.
  fs.rmSync(DAEMON, { recursive: true, force: true });
  fs.mkdirSync(DAEMON, { recursive: true });
  fs.writeFileSync(path.join(DAEMON, 'hub_1.json'), JSON.stringify({ pid: process.pid, httpPort: 9, csrfToken: 'x', lsVersion: '9.9.9' }));
  const broken = run('verify');
  assert.match(broken.out, /WARN  Antigravity app: running \(9\.9\.9\), but its local interface does not answer as duet expects/);
  assert.equal(broken.code, 0);
  fs.rmSync(DAEMON, { recursive: true, force: true });
});

test('a moved duet folder is caught, with the fix', () => {
  const cfg = path.join(HOME, '.codex', 'config.toml');
  const moved = path.resolve('/nowhere/codex-antigravity-duet/bin/duet.js');
  const escapedCli = CLI.replace(/\\/g, '\\\\');
  const escapedMoved = moved.replace(/\\/g, '\\\\');
  const raw = fs.readFileSync(cfg, 'utf8');
  fs.writeFileSync(cfg, raw.includes(escapedCli) ? raw.replace(escapedCli, escapedMoved) : raw.replace(CLI, moved));
  const { out, code } = run('verify');
  assert.equal(code, 1);
  assert.match(out, /FAIL  Codex: duet MCP server: it points to .*nowhere[\\/]codex-antigravity-duet[\\/]bin[\\/]duet\.js, which does not exist \(was the duet folder moved\?\)/);
  assert.match(out, /Fix: run "node bin\/duet\.js install" from the duet folder where it is now/);
  run('install');
  assert.equal(run('verify').code, 0, 'install from the right folder fixes it');
});

test('verify handles runtime=off cleanly without probing Claude or Cage', () => {
  const r = run('install', '--agents', 'codex,antigravity', '--claude-runtime', 'off');
  assert.equal(r.code, 0, r.out);
  const v = run('verify');
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /OK    Claude Code: disabled \(claudeCode\.runtime = off\)/);
  assert.match(v.out, /Result: PASS/);
});
