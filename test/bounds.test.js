// Keeping handed-over work cheap and in bounds: waiting in the background without model calls,
// limits on time, silence and repeated commands, no stopping to ask, and allowed paths.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-bounds-'));
const WORK = path.join(HOME, 'proj');
const git = (...a) => execFileSync('git', ['-C', WORK, ...a], { encoding: 'utf8' });
let tasks;

const withEnv = async (vars, fn) => {
  const saved = Object.fromEntries(Object.keys(vars).map((k) => [k, process.env[k]]));
  Object.assign(process.env, vars);
  try { return await fn(); } finally { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } }
};

before(async () => {
  process.env.HOME = HOME;
  process.env.DUET_CODEX_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
  process.env.DUET_AGY_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
  process.env.DUET_CLAUDE_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
  process.env.DUET_CAGE_BIN = path.join(HOME, 'no-cage');
  process.env.DUET_AG_DAEMON_DIR = path.join(HOME, 'no-app');
  for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED', 'DUET_MAX_ROUNDS', 'DUET_TASK_TIMEOUT_MIN', 'DUET_IDLE_TIMEOUT_MIN', 'DUET_REPEAT_LIMIT']) delete process.env[k];
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  fs.mkdirSync(path.join(HOME, '.duet'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.duet', 'state.json'), JSON.stringify({
    bridge: { codex: true, antigravity: true, claude: true },
    claudeCode: { runtime: 'native', source: 'explicit' },
  }));
  fs.mkdirSync(path.join(WORK, 'src'), { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(WORK, 'src', 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  tasks = await import('../src/tasks.js');
});
after(async () => {
  (await import('../src/hub.js')).closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('duet await waits in the background with a heartbeat, then prints the result; --timeout gives up without stopping the task', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'SLOW job' });
  assert.match(tasks.awaitCommand(t), new RegExp(`duet\\.js" await ${t.id}$`));
  const env = { ...process.env, DUET_AWAIT_HEARTBEAT_SEC: '1' };
  const short = spawnSync(process.execPath, [CLI, 'await', t.id, '--timeout', '1'], { env, encoding: 'utf8' });
  assert.equal(short.status, 124);
  assert.match(short.stderr, /still running after 1s; it goes on in the background/);
  const r = spawnSync(process.execPath, [CLI, 'await', t.id], { env: { ...env, DUET_AWAIT_HEARTBEAT_SEC: '0.2' }, encoding: 'utf8', timeout: 30000 });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /\[duet\] \d+s: t_[0-9a-f]+ still running/);
  assert.match(r.stdout, new RegExp(`Task ${t.id} — antigravity → codex — DONE[\\s\\S]*FAKE RESULT`));
  assert.ok(fs.existsSync(path.join(HOME, '.duet', 'jobs', t.id, 'final.json')), 'the result is also in a file, readable from inside a sandbox');
  assert.equal(spawnSync(process.execPath, [CLI, 'await', 't_nope'], { env, encoding: 'utf8' }).status, 1);
});

test('a task that runs too long, or goes quiet too long, is stopped and says how to go on', async () => {
  const slow = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'SLOW job', timeout_minutes: 0.02 })).id, 20);
  assert.equal(slow.status, 'failed');
  assert.match(slow.error, /Stopped by duet: it ran for 0\.02 minutes, the time limit for one task\.[\s\S]*task_followup continues the same session \(pass timeout_minutes for a longer limit\)/);
  assert.equal(slow.meta.stopped, 'time');
  const quiet = await withEnv({ DUET_IDLE_TIMEOUT_MIN: '0.02' }, async () => tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'SLOW job' })).id, 20));
  assert.equal(quiet.status, 'failed');
  assert.match(quiet.error, /nothing happened for 0\.02 minutes/);
  // Follow-ups keep the time limit given.
  const f = await tasks.followUp({ from: 'antigravity', taskId: slow.id, prompt: 'go on' });
  assert.equal(f.options.timeout_minutes, 0.02);
  await tasks.waitFor(f.id, 20);
});

test('an agent running the same command over and over is stopped (Codex and Claude)', async () => {
  await withEnv({ DUET_REPEAT_LIMIT: '4' }, async () => {
    const c = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Fix it REPEAT:npm test;' })).id, 20);
    assert.equal(c.status, 'failed');
    assert.match(c.error, /it ran the same command 4 times \(npm test\), which looks like going in circles[\s\S]*say what to do differently/);
    const k = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, prompt: 'Fix it TOOLLOOP' })).id, 20);
    assert.equal(k.status, 'failed');
    assert.match(k.error, /it ran the same command 4 times \(Bash \{"command":"npm test"\}\)/);
  });
});

test('workers are told not to stop and ask; an answer that ends with a question is flagged', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Do it ASKBACK' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.match(t.result, /DEV<<[\s\S]*Nobody can answer questions while you work: do not stop to ask whether to go on/);
  assert.match(t.result, /Should I also update the docs\?\n\n\[duet\] The answer ends with a question, and nobody was there to answer it/);
  const plain = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, prompt: 'Do it' })).id, 20);
  assert.doesNotMatch(plain.result, /ends with a question/);
});

test('allowed_paths: the worker is told, and files changed outside them are listed', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, isolate: true, allowed_paths: ['src'], prompt: 'Edit WRITE:src/a.txt=b; WRITE:README.md=oops; WRITE:docs/x.md=more;' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.match(t.result, /Only change files under: src \(relative to the task's folder\)/);
  assert.match(t.result, /\[duet\] Outside the allowed paths \(src\): (README\.md, docs\/x\.md|docs\/x\.md, README\.md)\. Check whether these changes were needed\./);
  const ok = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'Only src WRITE:src/b.txt=c;' })).id, 20);
  assert.deepEqual(ok.options.allowed_paths, ['src'], 'follow-ups keep them');
  tasks.discardTask(t.id);
  const globbed = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: WORK, isolate: true, allowed_paths: ['src/*.txt', 'docs/**'], prompt: 'Edit WRITE:src/a.txt=b; WRITE:docs/deep/x.md=more; WRITE:src/sub/y.txt=no;' })).id, 20);
  assert.match(globbed.result, /Outside the allowed paths \(src\/\*\.txt, docs\/\*\*\): src\/sub\/y\.txt\./);
  tasks.discardTask(globbed.id);
});
