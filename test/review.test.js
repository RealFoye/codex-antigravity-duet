// Review loops: edit tasks report exactly what they changed, and isolated tasks
// work in a git worktree until the delegating side applies or discards them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-review-'));
const REPO = path.join(HOME, 'repo');
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' });
const inRepo = (f) => path.join(REPO, f);
const readRepo = (f) => fs.readFileSync(inRepo(f), 'utf8').replace(/\r\n/g, '\n');

let tasks;

before(async () => {
  process.env.HOME = HOME;
  process.env.DUET_CODEX_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
  process.env.DUET_AGY_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
  process.env.DUET_CLAUDE_BIN = path.join(HOME, 'no-claude');
  process.env.DUET_CAGE_BIN = path.join(HOME, 'no-cage');
  delete process.env.CODEX_HOME;
  delete process.env.DUET_DELEGATED;
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');

  fs.mkdirSync(path.join(REPO, 'src'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(inRepo('README.md'), 'old readme\n');
  fs.writeFileSync(inRepo('other.txt'), 'committed\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  // The user's own uncommitted work must never show up as the agent's changes.
  fs.writeFileSync(inRepo('other.txt'), 'my uncommitted edit\n');
  fs.writeFileSync(inRepo('scratch.txt'), 'my untracked file\n');

  tasks = await import('../src/tasks.js');
});

after(async () => {
  (await import('../src/hub.js')).closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('an edit task lists only the files the agent changed, with the diff', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, allow_edits: true, prompt: 'WRITE:README.md=new readme;WRITE:src/new.js=hello;' });
  const d = await tasks.waitFor(t.id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.match(d.result, new RegExp(`Files changed by this task \\(already in ${escRe((fs.realpathSync.native || fs.realpathSync)(REPO))}\\)`));
  assert.match(d.result, /README\.md \| 2 \+-/);
  assert.match(d.result, /src\/new\.js \(new file\)/);
  assert.match(d.result, /^-old readme$/m);
  assert.match(d.result, /^\+new readme$/m);
  assert.match(d.result, /^\+hello$/m);
  assert.doesNotMatch(d.result, /other\.txt|scratch\.txt|my uncommitted edit/, "the user's own changes are not attributed to the agent");
  assert.ok(fs.existsSync(path.join(HOME, '.duet', 'jobs', t.id, 'changes.diff')));
  assert.equal(readRepo('README.md'), 'new readme\n');
  git('checkout', '--', 'README.md');
  fs.rmSync(inRepo('src/new.js'));
});

test('read-only tasks change nothing and report no diff', async () => {
  const d = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, prompt: 'WRITE:README.md=hacked;' })).id, 20);
  assert.equal(readRepo('README.md'), 'old readme\n');
  assert.doesNotMatch(d.result, /Files changed/);
});

test('review loop: isolated work, redo in the same worktree, then apply', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, isolate: true, prompt: 'Add a feature. WRITE:feature.txt=v1;' });
  assert.equal(t.options.allow_edits, true, 'isolate implies edits');
  const d1 = await tasks.waitFor(t.id, 20);
  assert.equal(d1.status, 'done', d1.error);
  assert.match(d1.result, /mode=auto/);
  assert.match(d1.result, /isolated worktree, NOT yet applied/);
  assert.match(d1.result, /^\+v1$/m);
  assert.match(d1.result, /task_apply .* task_followup .* task_discard/);
  assert.ok(!fs.existsSync(inRepo('feature.txt')), 'the project is untouched');
  const wt = d1.meta.worktree;
  assert.ok(fs.existsSync(path.join(wt.path, 'feature.txt')));

  // Not good enough: send it back.
  const f = await tasks.followUp({ from: 'codex', taskId: t.id, prompt: 'Use v2 instead. WRITE:feature.txt=v2;' });
  const d2 = await tasks.waitFor(f.id, 20);
  assert.equal(d2.meta.worktree.path, wt.path, 'the redo continues in the same worktree');
  assert.match(d2.result, /resumed=true/);
  assert.match(d2.result, /^\+v2$/m);
  assert.doesNotMatch(d2.result, /^\+v1$/m, 'the diff is the whole current proposal');
  assert.ok(!fs.existsSync(inRepo('feature.txt')));

  // Good now: accept it.
  assert.match(tasks.applyTask(f.id), /Applied the changes/);
  assert.equal(readRepo('feature.txt'), 'v2\n');
  assert.equal(readRepo('other.txt'), 'my uncommitted edit\n', "the user's work is kept");
  assert.ok(!fs.existsSync(wt.path), 'worktree removed');
  assert.match(git('status', '--porcelain'), /\?\? feature\.txt/, 'nothing staged or committed');
  assert.match(tasks.describe(tasks.refresh((await import('../src/hub.js')).hub().getTask(t.id))), /Worktree: .* \(applied\)/);
  await assert.rejects(tasks.followUp({ from: 'codex', taskId: f.id, prompt: 'more' }), /already applied/);
  assert.throws(() => tasks.applyTask(t.id), /already applied/);
  fs.rmSync(inRepo('feature.txt'));
});

test('discard drops isolated work without touching the project', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: path.join(REPO, 'src'), isolate: true, prompt: 'WRITE:x.js=1;' });
  const d = await tasks.waitFor(t.id, 20);
  assert.match(d.result, /src\/x\.js \(new file\)|src\/x\.js/, 'a subfolder cwd maps to the same subfolder in the worktree');
  assert.match(tasks.discardTask(t.id), /never touched/);
  assert.ok(!fs.existsSync(inRepo('src/x.js')));
  assert.ok(!fs.existsSync(d.meta.worktree.path));
});

test('apply refuses a patch that no longer fits, and keeps the worktree', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, isolate: true, prompt: 'WRITE:README.md=agent version;' });
  const d = await tasks.waitFor(t.id, 20);
  fs.writeFileSync(inRepo('README.md'), 'someone else changed it\n');
  assert.throws(() => tasks.applyTask(t.id), /no longer apply cleanly/);
  assert.equal(readRepo('README.md'), 'someone else changed it\n');
  assert.ok(fs.existsSync(d.meta.worktree.path), 'kept for manual review');
  tasks.discardTask(t.id);
  git('checkout', '--', 'README.md');
});

test('isolate needs a git repository', async () => {
  const plain = path.join(HOME, 'plain');
  fs.mkdirSync(plain, { recursive: true });
  await assert.rejects(tasks.delegate({ from: 'codex', to: 'antigravity', cwd: plain, isolate: true, prompt: 'x' }), /needs a git repository/);
  const direct = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: plain, prompt: 'hi' })).id, 20);
  assert.throws(() => tasks.applyTask(direct.id), /did not run in an isolated worktree/);
});

test('a Codex model the CLI cannot use is rejected up front, with the alternatives', async () => {
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, prompt: 'x', model: 'gpt-6.2-sol' }),
    /"gpt-6\.2-sol" is not available to this Codex CLI version.*Available: cli-model, gpt-other/s);
});

test('an isolated task whose worktree is missing refuses to run in the project folder', async () => {
  const { workDir } = await import('../src/runner.js');
  const task = { id: 't_x', cwd: REPO, options: { allow_edits: true }, meta: { worktree: { root: REPO, path: '/nonexistent/wt', cwd: '/nonexistent/wt' } } };
  assert.throws(() => workDir(task), /refusing to run in the project folder/);
  assert.throws(() => workDir({ ...task, meta: { worktree: { ...task.meta.worktree, closed: 'applied' } } }), /already applied/);
});

test('isolate: true toward Cage Claude is explicitly refused without downgrading to allow_edits', async () => {
  const { loadState, saveState } = await import('../src/state.js');
  const prev = loadState();
  try {
    saveState({ ...prev, bridge: { ...prev.bridge, claude: true }, claudeCode: { ...prev.claudeCode, runtime: 'cage', source: 'explicit', allowAntigravityClaude: false } });
    await assert.rejects(
      tasks.delegate({ from: 'codex', to: 'claude', cwd: REPO, isolate: true, prompt: 'Edit in Cage' }),
      /Isolated git worktrees.*not yet enabled for Cage[\s\S]*Refusing to silently downgrade/,
    );
  } finally {
    saveState(prev);
  }
});
