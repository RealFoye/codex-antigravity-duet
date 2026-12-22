// Real token usage and Codex's limits, the stop before Codex runs out, and acceptance checks
// that duet runs itself (in Codex's sandbox) after a task.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-usage-'));
const WORK = path.join(HOME, 'proj');
const git = (...a) => execFileSync('git', ['-C', WORK, ...a], { encoding: 'utf8' });
let tasks;

before(async () => {
  process.env.HOME = HOME;
  process.env.DUET_CODEX_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
  process.env.DUET_AGY_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
  process.env.DUET_CLAUDE_BIN = path.join(HOME, 'no-claude');
  process.env.DUET_CAGE_BIN = path.join(HOME, 'no-cage');
  process.env.DUET_AG_DAEMON_DIR = path.join(HOME, 'no-app');
  for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED', 'DUET_MAX_ROUNDS', 'DUET_QUOTA_STOP_PCT', 'FAKE_CODEX_NO_SANDBOX']) delete process.env[k];
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  fs.mkdirSync(WORK, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(WORK, 'ok.test.mjs'), "import test from 'node:test';\ntest('fine', () => {});\n");
  fs.writeFileSync(path.join(WORK, 'bad.test.mjs'), "import test from 'node:test';\nimport assert from 'node:assert';\ntest('broken', () => assert.equal(1, 2));\n");
  git('add', '.');
  git('commit', '-qm', 'init');
  tasks = await import('../src/tasks.js');
});
after(async () => {
  (await import('../src/hub.js')).closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a Codex task reports the tokens it used and Codex\'s limits; a conversation adds up its rounds', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Look around' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.deepEqual(t.meta.usage, { input: 1200, cached: 800, output: 34 });
  const d = tasks.describe(t);
  assert.match(d, /Tokens: 1,234 \(in 1,200, of which cached 800; out 34\)/);
  assert.match(d, /Codex limits: 5-hour limit 20% used \(resets (\d{4}-\d\d-\d\d )?\d\d:\d\d\), weekly limit 10% used \(resets .+\); as of/);

  // A resumed thread's totals include earlier turns; only this turn's tokens count.
  const f = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'And more' })).id, 20);
  assert.deepEqual(f.meta.usage, { input: 1200, cached: 800, output: 34 });
  assert.match(tasks.describe(f), /Tokens in this conversation so far \(2 rounds\): 2,468 \(in 2,400, of which cached 1,600; out 68\)/);

  const { statusReport } = await import('../src/status.js');
  assert.match(await statusReport(), /Usage limits: 5-hour limit 20% used .*; duet stops handing work to Codex at 90%/);
});

test('near a Codex limit, agents are stopped until the user agrees; the user is never stopped', async () => {
  await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'codex', cwd: WORK, prompt: 'Burn QUOTA95' })).id, 20);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'One more' }),
    /Stopped by duet: Codex reports its 5-hour limit is 95% used \(it resets (\d{4}-\d\d-\d\d )?\d\d:\d\d\), and duet stops handing work to Codex at 90%[\s\S]*user_approval/);
  const ok = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'One more QUOTA30', user_approval: '用吧，没关系' })).id, 20);
  assert.equal(ok.status, 'done', ok.error);
  assert.equal(ok.meta.quota_override.user_said, '用吧，没关系');
  // The limits reported by that run (30%) no longer stop anyone.
  const next = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Fine now' });
  await tasks.waitFor(next.id, 20);
  // Antigravity's limits are not reported, so tasks for it are never stopped this way.
  await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'codex', cwd: WORK, prompt: 'QUOTA99' })).id, 20);
  const ag = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: WORK, prompt: 'Read it' })).id, 20);
  assert.equal(ag.status, 'done', ag.error);
  assert.match(tasks.describe(ag), /Tokens: 440 \(in 400, of which cached 100; out 40\)/, 'agy CLI usage');
  await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'codex', cwd: WORK, prompt: 'QUOTA10' })).id, 20);
});

test('a check runs after the task, in the sandbox, and says PASSED or FAILED with the output', async () => {
  // Keep the asserted TAP output stable across Node versions and terminal types.
  const p = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Make the tests pass', check: 'node --test --test-reporter=tap ok.test.mjs' })).id, 20);
  assert.equal(p.status, 'done', p.error);
  assert.match(p.result, /\[duet check\] `node --test --test-reporter=tap ok\.test\.mjs` PASSED \(exit 0, [\d.]+s, in Codex's sandbox: no network, writes only in the folder\)/);
  assert.match(p.result, /# pass 1/);
  assert.match(tasks.describe(p), /Check: `node --test --test-reporter=tap ok\.test\.mjs` PASSED/);
  assert.match(p.result, /DEV<<[\s\S]*duet runs `node --test --test-reporter=tap ok\.test\.mjs` to check the work/, 'Codex is told about the check');

  const b = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Fix it', check: 'node --test --test-reporter=tap bad.test.mjs' })).id, 20);
  assert.equal(b.status, 'done', 'the work finished even though the check failed');
  assert.match(b.result, /`node --test --test-reporter=tap bad\.test\.mjs` FAILED \(exit 1/);
  assert.match(b.result, /not ok 1 - broken/);
  assert.match(tasks.describe(b), /Check: `node --test --test-reporter=tap bad\.test\.mjs` FAILED/);

  // Follow-ups run the same check again, unless told otherwise.
  const f = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: b.id, prompt: 'Try again' })).id, 20);
  assert.match(f.result, /`node --test --test-reporter=tap bad\.test\.mjs` FAILED/);
  const g = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: f.id, prompt: 'Drop it', check: '' })).id, 20);
  assert.doesNotMatch(g.result, /duet check/);
});

test('in isolate mode the check runs in the worktree, where the changes are', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, isolate: true, prompt: "Add a test WRITE:new.test.mjs=import test from 'node:test'\ntest('new', () => {});", check: 'node --test new.test.mjs' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.ok(!fs.existsSync(path.join(WORK, 'new.test.mjs')), 'the project is untouched');
  assert.match(t.result, /`node --test new\.test\.mjs` PASSED/, 'the new test exists only in the worktree, and passes there');
  tasks.discardTask(t.id);
});

test('checks that are not test/build/lint commands, or not one plain command, are refused up front', async () => {
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x', check: 'rm -rf build' }), /is not a test, build or lint command duet runs[\s\S]*duet checks allow/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x', check: 'npm test && rm -rf x' }), /one plain command/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x', check: 'npm test $(whoami)' }), /one plain command/);
  const { setAllowedChecks } = await import('../src/check.js');
  setAllowedChecks(['bash scripts/test.sh']);
  const { parseCheck } = await import('../src/check.js');
  assert.deepEqual(parseCheck('bash scripts/test.sh --fast'), ['bash', 'scripts/test.sh', '--fast'], 'the user can allow more');
  setAllowedChecks([]);
});

test('without a Codex sandbox the check is not run, and the result says why', async () => {
  process.env.FAKE_CODEX_NO_SANDBOX = '1';
  try {
    const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x', check: 'node --test ok.test.mjs' })).id, 20);
    assert.equal(t.status, 'done', t.error);
    assert.match(t.result, /\[duet check\] `node --test ok\.test\.mjs`: not run: this Codex .* cannot run commands in its sandbox/);
  } finally { delete process.env.FAKE_CODEX_NO_SANDBOX; }
});

test('an agent\'s Codex task is stopped mid-way when a limit reaches the threshold, keeping what was done', async () => {
  const hub = (await import('../src/hub.js')).hub();
  const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Big review CLIMB' })).id, 20);
  assert.equal(t.status, 'failed');
  assert.match(t.error, /Stopped by duet: while this task ran, Codex's 5-hour limit reached 92%[\s\S]*resume_after_reset/);
  assert.match(t.result, /Reviewed the first part\./, 'the partial work is kept');
  assert.match(tasks.describe(t), /Codex limits used by this task: 5-hour limit 20% → 92% \(\+72\), weekly limit 10% → 10%/);
  // The empty "premium" report Codex also sends did not erase the known limits.
  assert.match(tasks.describe(t), /Codex limits: 5-hour limit 92% used/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'more' }), /5-hour limit is 92% used/);
  // The user's own tasks are not stopped.
  const u = await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'codex', cwd: WORK, prompt: 'Mine CLIMB' })).id, 20);
  assert.equal(u.status, 'done', u.error);
  hub.setPref('quota.codex', null);
});

test('when Codex says the limit is reached, duet waits for the reset, and can start the task by itself then', async () => {
  const hub = (await import('../src/hub.js')).hub();
  const t = await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'codex', cwd: WORK, prompt: 'LIMITHIT' })).id, 20);
  assert.equal(t.status, 'failed');
  assert.match(t.error, /usage limit[\s\S]*duet will not hand work to Codex until (\d{4}-\d\d-\d\d )?15:29/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x' }), /Codex's usage limit is reached; Codex says to try again at (\d{4}-\d\d-\d\d )?15:29[\s\S]*resume_after_reset/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'x', resume_after_reset: true }), /needs the user's OK/);
  const w = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Carry on', resume_after_reset: true, user_approval: '额度恢复后自动继续' });
  assert.ok(w.options.start_at > Date.now(), 'it starts after the reset');
  await new Promise((r) => setTimeout(r, 1000));
  const waiting = hub.getTask(w.id);
  assert.equal(waiting.status, 'running');
  assert.match(tasks.describe(waiting), /Waiting: starts by itself at (\d{4}-\d\d-\d\d )?15:30, after the limit resets/);
  assert.equal(tasks.cancel(w.id).status, 'cancelled', 'a waiting task can be cancelled');
  hub.setPref('quota.codex', null);
});

test('model names are matched loosely, and a model list that cannot be read falls back to the last one read', async () => {
  const models = await import('../src/models.js');
  assert.equal(models.resolveModel('codex', 'GPT Other'), 'gpt-other');
  assert.equal(models.resolveModel('codex', 'CLI-Model'), 'cli-model');
  assert.equal(models.resolveModel('codex', 'nope'), 'nope');
  const saved = models.setChoice('codex', { model: 'gpt OTHER', effort: 'high' });
  assert.equal(saved.model, 'gpt-other');
  process.env.FAKE_CODEX_NO_MODELS = '1';
  try {
    const cache = path.join(HOME, '.duet', 'codex-models.json');
    const c = JSON.parse(fs.readFileSync(cache, 'utf8'));
    fs.writeFileSync(cache, JSON.stringify({ ...c, key: 'another-codex', at: 0 })); // stale, from another binary
    assert.deepEqual(models.codexModels().map((m) => m.slug), ['cli-model', 'gpt-other'], 'the last list read is used');
    fs.rmSync(cache);
    assert.match(models.formatOptions('codex'), /could not read the model list \(.*could not load models\)\. Ask again in a minute/);
  } finally { delete process.env.FAKE_CODEX_NO_MODELS; }
  models.setChoice('codex', { model: 'default' });
});

test('tasks from Antigravity\'s scratch folders are gathered in one Codex project', async () => {
  const a = path.join(HOME, '.gemini', 'antigravity', 'brain', 'conv-1', 'scratch', 'repos');
  const b = path.join(HOME, '.gemini', 'antigravity', 'brain', 'conv-2', 'scratch');
  fs.mkdirSync(a, { recursive: true });
  fs.mkdirSync(b, { recursive: true });
  const t1 = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: a, prompt: 'Look' })).id, 20);
  const t2 = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: b, prompt: 'Look' })).id, 20);
  assert.equal(t1.meta.codex_project.name, 'Antigravity scratch');
  assert.equal(t2.meta.codex_project.id, t1.meta.codex_project.id);
  assert.match(tasks.describe(t1), /Shown in: the Codex app, project "Antigravity scratch"/);
});

test('apps still running a duet server from before the last update are found', async () => {
  const { outdatedServers, CLI_PATH } = await import('../src/paths.js');
  const { spawn } = await import('node:child_process');
  const p = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)', CLI_PATH, 'mcp', '--as', 'antigravity'], { stdio: 'ignore' });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    // Pretend duet's code changed just now: the server started before that.
    const found = outdatedServers(Date.now() + 5000).filter((o) => o.pid === p.pid);
    assert.equal(found.length, 1);
    assert.equal(found[0].side, 'antigravity');
    assert.equal(outdatedServers(0).filter((o) => o.pid === p.pid).length, 0, 'a server started after the change is fine');
  } finally { p.kill(); }
});
