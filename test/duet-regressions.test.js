// No live agents: real CLI and MCP entry points, a throwaway hub and disposable Git repositories.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { Hub } from '../src/hub.js';
import { createWorktree, worktreeChanges, snapshot, changesSince } from '../src/git.js';
import { outsideAllowed, runJsonl } from '../src/runner.js';
import { formatFailureOutput } from '../scripts/verify-clean-install.mjs';

const CLI = fileURLToPath(new URL('../bin/duet.js', import.meta.url));
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-regressions-'));
process.env.HOME = home;
process.env.DUET_HOME = path.join(home, '.duet');
delete process.env.CODEX_HOME;
const db = new Hub(path.join(process.env.DUET_HOME, 'hub.db'));
after(() => { db.close(); fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); });

const cli = (...args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8', timeout: 4000 });
const task = (cwd) => db.createTask({ cwd, from: 'user', to: 'antigravity', title: 'test', prompt: 'test' });
const git = (cwd, ...args) => execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });

function isolated() {
  const root = fs.mkdtempSync(path.join(home, 'project-'));
  git(root, 'init', '-q');
  git(root, 'config', 'user.name', 'test');
  git(root, 'config', 'user.email', 'test@example.com');
  fs.writeFileSync(path.join(root, 'original.txt'), 'initial\n');
  git(root, 'add', 'original.txt');
  git(root, 'commit', '-qm', 'base');
  const { id } = task(root);
  const wt = createWorktree(root, path.join(process.env.DUET_HOME, 'jobs', id, 'worktree'));
  db.updateTask(id, { status: 'done', meta: { worktree: wt } });
  return { id, root, wt };
}

for (const mixed of [false, true]) {
  test('duet apply preserves isolated commits' + (mixed ? ' and subsequent edits' : ' even with a clean worktree'), () => {
    const { id, root, wt } = isolated();
    fs.writeFileSync(path.join(root, 'original.txt'), 'local edit\n');
    fs.writeFileSync(path.join(wt.path, 'proposal.txt'), 'committed\n');
    git(wt.path, 'add', 'proposal.txt');
    git(wt.path, 'commit', '-qm', 'proposal');
    if (mixed) fs.writeFileSync(path.join(wt.path, 'extra.txt'), 'follow-up\n');
    const review = worktreeChanges(wt);
    const result = cli('apply', id);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /Applied the changes/);
    assert.ok(review.names.includes('proposal.txt'), 'review must show the same proposal that apply brings in');
    const readText = (f) => fs.readFileSync(path.join(root, f), 'utf8').replace(/\r\n/g, '\n');
    assert.equal(readText('proposal.txt'), 'committed\n');
    if (mixed) assert.equal(readText('extra.txt'), 'follow-up\n');
    assert.equal(readText('original.txt'), 'local edit\n');
    assert.equal(git(root, 'diff', '--cached', '--name-only'), '');
    assert.equal(fs.existsSync(wt.path), false);
  });
}

test('duet apply keeps an isolated worktree if its original commit is unknown', () => {
  const { id, wt } = isolated();
  delete wt.base;
  db.updateTask(id, { meta: { worktree: wt } });
  const r = cli('apply', id);
  assert.equal(r.status, 1);
  assert.match(r.stderr, /original commit/);
  assert.ok(fs.existsSync(wt.path));
});

test('both change trackers check both sides of a rename and retain Unicode paths', () => {
  const { wt } = isolated();
  const snap = snapshot(wt.path);
  fs.mkdirSync(path.join(wt.path, 'src'));
  git(wt.path, 'mv', 'original.txt', 'src/中文.txt');
  for (const changes of [changesSince(snap), worktreeChanges(wt)]) {
    assert.deepEqual(new Set(changes.names), new Set(['original.txt', 'src/中文.txt']));
    assert.deepEqual(outsideAllowed({ cwd: wt.path, options: { allowed_paths: ['src/*.txt'] } }, changes), ['original.txt']);
  }
});

for (const mode of ['unwritable', 'incomplete']) {
  test('duet await prints the stored result when the cache is ' + mode, () => {
    const { id } = task(home);
    db.updateTask(id, { status: 'done', result: 'database result' });
    const cache = path.join(process.env.DUET_HOME, 'jobs', id, 'final.json');
    fs.mkdirSync(path.dirname(cache), { recursive: true });
    if (mode === 'unwritable') fs.mkdirSync(cache); // deterministic EISDIR even as root
    else fs.writeFileSync(cache, '{}');
    const r = cli('await', id, '--timeout', '0.25');
    assert.equal(r.status, 0, String(r.error || r.stderr));
    assert.match(r.stdout, /database result/);
  });
}

test('duet await rejects an invalid timeout rather than waiting indefinitely', () => {
  const { id } = task(home);
  const r = cli('await', id, '--timeout', 'oops');
  assert.equal(r.status, 1, String(r.error || r.stderr));
  assert.match(r.stderr, /--timeout/);
  assert.equal(db.getTask(id).status, 'queued');
});

test('JSONL output preserves Chinese characters split across pipe chunks', async () => {
  const events = [];
  const r = await runJsonl(process.execPath, ['-e', 'console.log(JSON.stringify({text:"中文".repeat(70000)}))'], {
    cwd: home, eventsFile: path.join(home, 'events.jsonl'), onEvent: (event) => events.push(event),
  });
  assert.equal(r.code, 0, r.stderr);
  assert.equal(events.length, 1);
  assert.ok(events[0].text === '中文'.repeat(70000));
});

test('the MCP worker returns long Chinese text intact', async () => {
  const body = '中文'.repeat(70000);
  db.addMessage({ from: 'user', to: 'codex', body });
  const client = new Client({ name: 'test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--as', 'codex'], env: { ...process.env }, stderr: 'pipe' }));
    const r = await client.callTool({ name: 'read_inbox', arguments: {} });
    assert.ok(r.content[0].text.endsWith(body));
  } finally { await client.close(); }
});

for (const pair of ['codex,claude', 'antigravity,claude']) {
  test('duet install and verify use the selected pair: ' + pair, () => {
    const tmp = fs.mkdtempSync(path.join(home, 'pair-'));
    const fake = (agent) => path.resolve(path.dirname(CLI), '../test/fixtures/fake-' + agent + '.mjs');
    const env = {
      ...process.env, HOME: tmp, DUET_HOME: path.join(tmp, '.duet'), DUET_SKIP_SERVER_CHECK: '1',
      DUET_CODEX_BIN: pair.includes('codex') ? fake('codex') : path.join(tmp, 'no-codex'),
      DUET_AGY_BIN: pair.includes('antigravity') ? fake('agy') : path.join(tmp, 'no-agy'),
      DUET_AG_DAEMON_DIR: path.join(tmp, 'no-app'), DUET_CLAUDE_BIN: fake('claude'), DUET_CAGE_BIN: path.join(tmp, 'no-cage'),
    };
    const run = (...args) => spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 30000 });
    const setup = run('install', '--agents', pair, '--claude-runtime', 'native');
    assert.equal(setup.status, 0, setup.stderr);
    const verify = run('verify');
    assert.equal(verify.status, 0, verify.stdout + verify.stderr);
    assert.match(verify.stdout, /starts and offers ask_claude/);
    assert.match(verify.stdout, /Result: PASS/);
    const excluded = pair.includes('codex') ? /Antigravity/ : /Codex/;
    assert.doesNotMatch(setup.stdout.split('Done.').pop(), excluded);
    assert.doesNotMatch(verify.stdout, excluded);
  });
}

test('automatic installation does not add a missing Codex to Antigravity + Claude Code', () => {
  const tmp = fs.mkdtempSync(path.join(home, 'auto-'));
  const env = {
    ...process.env, HOME: tmp, DUET_HOME: path.join(tmp, '.duet'), DUET_CODEX_BIN: path.join(tmp, 'no-codex'),
    DUET_AGY_BIN: path.resolve(path.dirname(CLI), '../test/fixtures/fake-agy.mjs'),
    DUET_CLAUDE_BIN: path.resolve(path.dirname(CLI), '../test/fixtures/fake-claude.mjs'),
    DUET_CAGE_BIN: path.join(tmp, 'no-cage'),
    DUET_AG_DAEMON_DIR: path.join(tmp, 'no-app'),
  };
  const r = spawnSync(process.execPath, [CLI, 'install', '--claude-runtime', 'native'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /Setting duet up for: Antigravity, Claude/);
  assert.ok(!fs.existsSync(path.join(tmp, '.codex', 'config.toml')));
});

test('duet await reflects a worktree closed from another round', () => {
  const { id, root, wt } = isolated();
  const follow = db.createTask({ from: 'user', to: 'antigravity', cwd: root, title: 'redo', prompt: 'redo', parentId: id });
  db.updateTask(follow.id, { status: 'done', meta: { worktree: wt } });
  assert.match(cli('await', id).stdout, /Worktree: .*changes not applied yet/);
  assert.equal(cli('discard', follow.id).status, 0);
  assert.match(cli('await', id).stdout, /Worktree: .* \(discarded\)/);
});

test('clean-install failure formatter surfaces early TAP failures above a passing tail', () => {
  const tap = [
    '# Subtest: early broken test',
    'not ok 1 - early broken test',
    '  ---',
    '  duration_ms: 12.3',
    "  error: 'ENOTEMPTY: directory not empty'",
    '  ...',
    ...Array.from({ length: 80 }, (_, i) => `ok ${i + 2} - later passing test ${i + 2}`),
    '# tests 81',
    '# pass 80',
    '# fail 1',
  ].join('\n');
  const formatted = formatFailureOutput(tap);
  assert.match(formatted, /--- failing tests ---/);
  assert.match(formatted, /not ok 1 - early broken test/);
  assert.match(formatted, /ENOTEMPTY: directory not empty/);
  assert.match(formatted, /--- tail ---[\s\S]*# fail 1/);
});
