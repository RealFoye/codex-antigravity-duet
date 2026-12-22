// Real Duet MCP server and Git, deterministic worker. No agent account required.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const cli = fileURLToPath(new URL('../bin/duet.js', import.meta.url));
const fixture = fileURLToPath(new URL('../test/fixtures/fake-agy.mjs', import.meta.url));
if (process.platform !== 'win32') fs.accessSync(fixture, fs.constants.X_OK);

const realpath = fs.realpathSync.native || fs.realpathSync;
const home = realpath(fs.mkdtempSync(path.join(os.tmpdir(), 'duet-demo-')));
const repo = path.join(home, 'checkout');
const file = 'checkout.html';
const env = {
  ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot, ComSpec: process.env.ComSpec, PATHEXT: process.env.PATHEXT } : {}),
  HOME: home, DUET_HOME: path.join(home, '.duet'), DUET_SKIP_SERVER_CHECK: '1',
  DUET_AG_BACKEND: 'cli', DUET_AGY_BIN: fixture, DUET_AG_DAEMON_DIR: path.join(home, 'no-app'),
  DUET_CODEX_BIN: path.join(home, 'no-codex'), DUET_CLAUDE_BIN: path.join(home, 'no-claude'), DUET_CAGE_BIN: path.join(home, 'no-cage'),
  GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: '1',
  PATH: path.dirname(process.execPath) + path.delimiter + (process.env.PATH || process.env.Path || ''), LANG: 'C',
};
const run = (cmd, ...args) => execFileSync(cmd, args, { cwd: repo, env, encoding: 'utf8' });
const git = (...args) => run('git', ...args);
const read = (dir) => fs.readFileSync(path.join(dir, file), 'utf8').replace(/\r\n/g, '\n');
const button = (label) => '<button>' + label + '</button>';
const original = button('Continue');
const client = new Client({ name: 'duet-offline-demo', version: '1.0' });

async function call(name, args) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text;
  if (result.isError) throw new Error(text);
  return text;
}

function proposal(result, expected) {
  assert.match(result, /^Task t_[0-9a-f]+ .* DONE$/m, 'Expected a completed task');
  const id = result.match(/^Task (t_[0-9a-f]+)/m)[1];
  const dir = result.match(/^Worktree: (.+) \(changes not applied yet:/m)[1];
  const session = result.match(/^Antigravity conversation: (.+)$/m)[1];
  assert.notEqual(realpath(dir), repo);
  assert.equal(read(dir), expected + '\n');
  // Validate the diff reported through MCP, not just the files on disk.
  const diff = result.match(/^[-+]<button>.*<\/button>$/gm);
  assert.deepEqual(diff, ['-' + original, '+' + expected]);
  assert.equal(read(repo), original + '\n');
  assert.equal(git('status', '--porcelain'), '');
  return { id, dir, session, diff };
}

try {
  fs.mkdirSync(repo);
  git('init', '-q');
  fs.writeFileSync(path.join(repo, file), original + '\n');
  git('add', file);
  git('-c', 'user.name=Demo', '-c', 'user.email=demo@example.com', 'commit', '-qm', 'Original button');
  const head = git('rev-parse', 'HEAD');
  // --as names the MCP caller role. No Codex process or real agent is started.
  await client.connect(new StdioClientTransport({
    command: process.execPath, args: [cli, 'mcp', '--as', 'codex'], cwd: repo, env, stderr: 'pipe',
  }));

  assert.equal(git('status', '--short'), '');
  console.log('Duet | Real MCP + Git | Offline scripted worker');
  console.log('\n1. Start with a clean checkout');
  console.log('$ cat ' + file);
  console.log(read(repo).trimEnd());
  console.log('Original checkout: clean');

  const request = 'Clarify the checkout button.';
  const v1 = button('Buy now');
  const first = await call('ask_antigravity', {
    cwd: repo, isolate: true, model: 'default', wait_seconds: 20,
    prompt: request + ' WRITE:' + file + '=' + v1 + ';',
  });
  const draft = proposal(first, v1);
  assert.match(first, /resumed=false/);
  console.log('\n2. Review the first diff');
  console.log('ask_antigravity  isolate: true');
  console.log(request);
  console.log(draft.diff.join('\n'));
  console.log('Original checkout: clean');

  const feedback = 'This opens a review. No charge yet.';
  const v2 = button('Review order');
  const second = await call('task_followup', {
    task_id: draft.id, wait_seconds: 20,
    prompt: feedback + ' WRITE:' + file + '=' + v2 + ';',
  });
  const revision = proposal(second, v2);
  assert.notEqual(revision.id, draft.id);
  assert.equal(revision.dir, draft.dir);
  assert.equal(revision.session, draft.session);
  assert.match(second, /resumed=true/);
  assert.equal(git('rev-parse', 'HEAD'), head);
  console.log('\n3. Ask for a revision');
  console.log('task_followup  same session + worktree');
  console.log(feedback);
  console.log(revision.diff.join('\n'));
  console.log('Original checkout: still clean');

  const applied = await call('task_apply', { task_id: revision.id });
  assert.ok(applied.startsWith('Applied the changes from task ' + revision.id + ' '));
  assert.equal(read(repo), v2 + '\n');
  assert.equal(git('rev-parse', 'HEAD'), head);
  assert.equal(git('diff', '--cached', '--name-only'), '');
  assert.equal(fs.existsSync(revision.dir), false);
  const status = git('status', '--short');
  assert.equal(status, ' M ' + file + '\n');
  console.log('\n4. Apply only the revision');
  console.log('task_apply  revision 2');
  console.log('$ cat ' + file);
  console.log(read(repo).trimEnd());
  console.log('$ git status --short');
  console.log(status.trimEnd());
  console.log('Unstaged. No new commit.');
} finally {
  try { await client.close(); } finally { fs.rmSync(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
}
