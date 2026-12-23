// Antigravity tasks run in the Antigravity app (a fake of its local server here), inside
// the app project of their folder, without anyone having to click; without the app
// they fall back to the agy CLI.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FAKE_APP = path.join(ROOT, 'test', 'fixtures', 'fake-ag-app.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-agapp-'));
const DAEMON = path.join(HOME, 'ag-daemon');
const PROJECTS = path.join(HOME, '.gemini', 'config', 'projects');
const REPO = path.join(HOME, 'Desktop', 'proj111');
const git = (...a) => execFileSync('git', ['-C', REPO, ...a], { encoding: 'utf8' });

let app;
let tasks;
let hubMod;

async function startApp() {
  const p = spawn(process.execPath, [FAKE_APP, DAEMON, PROJECTS], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    p.stdout.on('data', (c) => { if (String(c).includes('READY')) resolve(); });
    p.on('exit', (code) => reject(new Error(`fake app exited ${code}`)));
  });
  return p;
}

async function appState() {
  const f = fs.readdirSync(DAEMON).find((x) => x.endsWith('.json'));
  const d = JSON.parse(fs.readFileSync(path.join(DAEMON, f), 'utf8'));
  const r = await fetch(`http://127.0.0.1:${d.httpPort}/x/FakeLog`, { method: 'POST', headers: { 'x-codeium-csrf-token': d.csrfToken }, body: '{}' });
  return r.json();
}

const projectFiles = () => fs.readdirSync(PROJECTS).filter((f) => f.endsWith('.json')).map((f) => JSON.parse(fs.readFileSync(path.join(PROJECTS, f), 'utf8')));

before(async () => {
  process.env.HOME = HOME;
  process.env.DUET_AG_DAEMON_DIR = DAEMON;
  process.env.DUET_CODEX_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
  process.env.DUET_AGY_BIN = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
  process.env.DUET_CLAUDE_BIN = path.join(HOME, 'no-claude');
  process.env.DUET_CAGE_BIN = path.join(HOME, 'no-cage');
  delete process.env.CODEX_HOME;
  delete process.env.DUET_DELEGATED;
  delete process.env.DUET_AG_BACKEND;
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  fs.mkdirSync(PROJECTS, { recursive: true });
  // Projects the app does not show as folders, which must never be picked.
  fs.writeFileSync(path.join(PROJECTS, 'default-cli-project.json'), JSON.stringify({ id: 'default-cli-project', name: 'CLI Project', projectResources: {} }));
  fs.mkdirSync(REPO, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(REPO, 'a.txt'), 'old\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  app = await startApp();
  tasks = await import('../src/tasks.js');
  hubMod = await import('../src/hub.js');
});

after(() => {
  app?.kill();
  hubMod?.closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('a read-only task runs in the app, in a new project named after the folder, and only reading commands are approved', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Look around. CMD:ls -1; CMD:touch x.txt; CMD:git log --oneline;' });
  const d = await tasks.waitFor(t.id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.equal(d.meta.backend, 'app');
  assert.match(d.external_id, /^app-conv-/);
  assert.match(d.result, /preset=AGENT_PERMISSION_PRESET_REQUEST_REVIEW/);
  assert.match(d.result, /ran=\[ls -1, git log --oneline\] denied=\[touch x\.txt\]/);
  assert.match(d.result, /duet declined 1 approval request\(s\) in the Antigravity app[\s\S]*command: touch x\.txt/);
  assert.match(d.result, /title=\[Codex\] Look around/);
  assert.match(d.result, /This is a read-only task/);
  assert.match(d.result, /do not hand this task, or parts of it, to Codex/);

  const projects = projectFiles().filter((p) => p.id !== 'default-cli-project');
  assert.equal(projects.length, 1);
  assert.equal(projects[0].name, 'proj111');
  assert.equal(projects[0].projectResources.resources[0].folderUri, pathToFileURL(fs.realpathSync(REPO)).href);
  assert.match(d.result, new RegExp(`project=${projects[0].id}`));
  assert.match(tasks.describe(d), /Shown in: the Antigravity app, project "proj111"/);
  assert.match(tasks.describe(d), /Tokens: 170 \(in 150, of which cached 50; out 20\)/, 'usage as the app reports it');
});

test('a read-only task that still edits a file is flagged, with the diff and an undo command', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: path.join(REPO), prompt: 'Read only please. WRITE:notes.md=sneaky;' });
  const d = await tasks.waitFor(t.id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.match(d.result, /WARNING: this was a read-only task, but these files changed while it ran/);
  assert.match(d.result, /notes\.md \(new file\)/);
  assert.match(d.result, /apply -R/);
  assert.equal(projectFiles().filter((p) => p.name === 'proj111').length, 1, 'the project is reused, not created again');
  fs.rmSync(path.join(REPO, 'notes.md'));
});

test('edit tasks use the Auto preset, follow-ups continue the same conversation, and models map onto the app', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, allow_edits: true, model: 'agy-model-a-low', prompt: 'Fix it. WRITE:a.txt=new; CMD:npm test;' });
  const d = await tasks.waitFor(t.id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.match(d.result, /preset=AGENT_PERMISSION_PRESET_AUTO model=M_A_LOW/);
  assert.match(d.result, /ran=\[npm test\] denied=\[\]/);
  assert.match(d.result, /Files changed by this task[\s\S]*a\.txt/);
  assert.doesNotMatch(d.result, /declined/);

  const f = await tasks.followUp({ from: 'codex', taskId: t.id, prompt: 'Think harder about it.', effort: 'high' });
  const fd = await tasks.waitFor(f.id, 20);
  assert.equal(fd.status, 'done', fd.error);
  assert.equal(fd.external_id, d.external_id);
  assert.match(fd.result, /messages=2/);
  assert.match(fd.result, /model=M_A_HIGH/, 'a thinking level picks that variant of the model');
  assert.match(fd.result, /PROMPT<<Think harder about it\.>>/);
  assert.match(tasks.describe(fd), /Shown in: the Antigravity app, project "proj111"/);
  git('checkout', '--', 'a.txt');
});

test('without a chosen model, the app gets its default model (it refuses to start without one)', async () => {
  const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Which model?' })).id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.match(d.result, /model=M_A_HIGH/);
});

test('a conversation duet started in the app cannot hand work on through duet', async () => {
  // As in the real app, calling a duet tool asks for approval: duet declines it, saying why.
  const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, allow_edits: true, prompt: 'Do it. DUET:ask_codex;' })).id, 20);
  assert.equal(d.status, 'done', d.error);
  assert.match(d.result, /denied=\[mcp:ask_codex\]/);
  assert.match(d.result, /mcp: duet_bridge\/ask_codex/);
  assert.match((await appState()).convs[d.external_id].denyReasons[0], /handed a task through duet, so it cannot use the duet tools/);

  // If the user set duet's tools to "always allow" in the app, duet sees the call coming from that conversation.
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, allow_edits: true, prompt: 'Do it. DUETRUN:ask_codex;' });
  let cur = t;
  for (let i = 0; i < 40 && !cur.external_id; i++) { await new Promise((r) => setTimeout(r, 100)); cur = hubMod.hub().getTask(t.id); }
  await new Promise((r) => setTimeout(r, 800));
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, prompt: 'bounce this back' }), /handed a task through duet, so it cannot hand work on/);
  const done = await tasks.waitFor(t.id, 20);
  assert.equal(done.status, 'done', done.error);
  assert.match(done.result, /ran=\[mcp:ask_codex\]/);
  // Once that conversation is no longer calling duet, Antigravity can hand work to Codex again.
  const ok = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', cwd: REPO, prompt: 'A real request' })).id, 20);
  assert.equal(ok.status, 'done', ok.error);
});

test('a conversation someone stopped in the app is reported as stopped, not as a mystery', async () => {
  const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'STOPPED' })).id, 20);
  assert.equal(d.status, 'failed');
  assert.match(d.error, /stopped in the Antigravity app \(someone pressed stop there\)/);
  const f = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'PLEASE FAIL' })).id, 20);
  assert.match(f.error, /fake app failure/);
});

async function setQuota(model, remaining) {
  const f = fs.readdirSync(DAEMON).find((x) => x.endsWith('.json'));
  const d = JSON.parse(fs.readFileSync(path.join(DAEMON, f), 'utf8'));
  await fetch(`http://127.0.0.1:${d.httpPort}/x/FakeSetQuota`, { method: 'POST', headers: { 'x-codeium-csrf-token': d.csrfToken }, body: JSON.stringify({ model, remaining }) });
}

test('when the chosen Antigravity model has no quota left, the agent is told the options, or the user\'s fallback is used', async () => {
  const models = await import('../src/models.js');
  await setQuota('M_A_HIGH', 0); // the default model's quota is used up
  try {
    await assert.rejects(tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Look' }),
      /Stopped by duet: Antigravity's quota for Model A \(High\) is used up; it resets at[\s\S]*Model A \(Low\) \(model "model-a-low", 100% left\)[\s\S]*e\.g\. "model-a-low"[\s\S]*fallback[\s\S]*resume_after_reset/);
    // The user chose a fallback for this case: it is used, and the result says so.
    models.setChoice('antigravity', { model: 'default', fallback: 'Model A low' });
    const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Look' })).id, 20);
    assert.equal(d.status, 'done', d.error);
    assert.match(d.result, /model=M_A_LOW/);
    assert.match(tasks.describe(d), /Model switch: Antigravity's quota for Model A \(High\) is used up \(resets (\d{4}-\d\d-\d\d )?\d\d:\d\d\), so this task uses the fallback model the user chose: Model A \(Low\)/);
    assert.match(models.describeChoice('antigravity'), /fallback when its quota is used up: (agy-)?model-a-low/);
  } finally {
    await setQuota('M_A_HIGH', 1);
    models.setChoice('antigravity', { model: 'default', fallback: 'none' });
  }
});

test('a model whose quota runs out mid-task is named in the error, with what the user can do', async () => {
  try {
    const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Work EXHAUST' })).id, 20);
    assert.equal(d.status, 'failed');
    // Late in the day the reset falls on the next day and carries its date.
    assert.match(d.error, /Antigravity's quota for Model A \(High\) ran out; it resets at (\d{4}-\d\d-\d\d )?\d\d:\d\d[\s\S]*resume_after_reset/);
  } finally {
    await setQuota('M_A_HIGH', 1); // a failure here must not leave the quota used up for the tests after it
  }
});

test('without Claude Code, Codex asks "Claude" as a Claude model in Antigravity, on Antigravity\'s quota', async () => {
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin', 'duet.js'), 'mcp', '--as', 'codex'], env: { ...process.env, DUET_CLAUDE_BIN: path.join(HOME, 'no-claude'), DUET_CAGE_BIN: path.join(HOME, 'no-cage') }, stderr: 'pipe' }));
  const textOf = (r) => r.content.map((c) => c.text).join('\n');
  try {
    assert.ok((await client.listTools()).tools.some((t) => t.name === 'ask_claude'));
    const first = textOf(await client.callTool({ name: 'ask_claude', arguments: { prompt: 'Review it', cwd: REPO } }));
    assert.match(first, /NOT STARTED[\s\S]*In Antigravity — uses Antigravity's quota, not the Claude plan:[\s\S]*claude-sonnet-5-5-medium \(Claude Sonnet 5\.5 \(Medium\)\) — 100% quota left/);
    assert.doesNotMatch(first, /In Claude Code/, 'Claude Code is not installed here');
    assert.match(textOf(await client.callTool({ name: 'set_claude_model', arguments: { model: 'Claude Sonnet 5.5 medium' } })), /claude-sonnet-5-5-medium \(in Antigravity, on its quota\)/);
    const r = textOf(await client.callTool({ name: 'ask_claude', arguments: { prompt: 'Review it', cwd: REPO, wait_seconds: 20 } }));
    assert.match(r, /codex → claude \(in Antigravity\) — DONE/);
    assert.match(r, /model=M_CLAUDE/);
    assert.match(r, /Shown in: the Antigravity app, project "proj111" \(a Claude model in Antigravity\)/);
  } finally {
    await client.close();
    hubMod.hub().setPref('model.claude', null);
  }
});

test('a conversation in the app that goes quiet, or repeats one command, is stopped', async () => {
  const saved = { idle: process.env.DUET_IDLE_TIMEOUT_MIN, repeat: process.env.DUET_REPEAT_LIMIT };
  try {
    process.env.DUET_IDLE_TIMEOUT_MIN = '0.02';
    const q = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'SLOW CMD:ls;' })).id, 20);
    assert.equal(q.status, 'failed');
    assert.match(q.error, /Stopped by duet: nothing happened for 0\.02 minutes/);
    assert.equal((await appState()).convs[q.external_id].cancelled, true, 'the conversation in the app is stopped too');
    delete process.env.DUET_IDLE_TIMEOUT_MIN;
    process.env.DUET_REPEAT_LIMIT = '3';
    const l = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, allow_edits: true, prompt: 'Fix CMD:npm test; CMD:npm test; CMD:npm test; CMD:npm test; CMD:npm test;' })).id, 20);
    assert.equal(l.status, 'failed');
    assert.match(l.error, /it ran the same command 3 times \(npm test\)/);
  } finally {
    for (const [k, v] of [['DUET_IDLE_TIMEOUT_MIN', saved.idle], ['DUET_REPEAT_LIMIT', saved.repeat]]) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
});

test('cancel stops the conversation in the app', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'SLOW CMD:ls;' });
  let cur = t;
  for (let i = 0; i < 40 && !cur.external_id; i++) { await new Promise((r) => setTimeout(r, 100)); cur = hubMod.hub().getTask(t.id); }
  assert.ok(cur.external_id, 'the conversation started');
  assert.equal(tasks.cancel(t.id).status, 'cancelled');
  await new Promise((r) => setTimeout(r, 1500));
  assert.equal((await appState()).convs[cur.external_id].cancelled, true);
  assert.equal(hubMod.hub().getTask(t.id).status, 'cancelled');
});

test('task_cancel stops the conversation in the app also when the runner cannot, as on Windows', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'SLOW CMD:ls;' });
  let cur = t;
  for (let i = 0; i < 40 && !cur.external_id; i++) { await new Promise((r) => setTimeout(r, 100)); cur = hubMod.hub().getTask(t.id); }
  assert.ok(cur.external_id, 'the conversation started');
  process.kill(cur.meta.runner_pid, 'SIGKILL'); // no signal handler runs, as when Windows ends a process
  const out = execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', path.join(ROOT, 'bin', 'duet.js'), '_mcp-call', 'codex'], { input: JSON.stringify({ name: 'task_cancel', arguments: { task_id: t.id } }), encoding: 'utf8', timeout: 20000 });
  assert.match(out, /CANCELLED/);
  assert.equal((await appState()).convs[cur.external_id].cancelled, true);
});

test('without the app, tasks fall back to the agy CLI, and app conversations cannot be continued', async () => {
  const appTask = hubMod.hub().listTasks({ to: 'antigravity', status: 'done' }).find((x) => x.meta.backend === 'app');
  process.env.DUET_AG_DAEMON_DIR = path.join(HOME, 'no-app');
  try {
    const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', cwd: REPO, prompt: 'Anyone there?' })).id, 20);
    assert.equal(d.status, 'done', d.error);
    assert.equal(d.meta.backend, 'cli');
    assert.match(d.result, /^AGY RESULT conv=agy-conv-1/);
    assert.match(tasks.describe(d), /Shown in: not in the Antigravity app/);

    const f = await tasks.waitFor((await tasks.followUp({ from: 'codex', taskId: appTask.id, prompt: 'More?' })).id, 20);
    assert.equal(f.status, 'failed');
    assert.match(f.error, /lives in the Antigravity app, which is not running\. Open the Antigravity app/);
  } finally {
    process.env.DUET_AG_DAEMON_DIR = DAEMON;
  }
});

test('status says whether the app is running', () => {
  const out = execFileSync(process.execPath, [path.join(ROOT, 'bin', 'duet.js'), 'status'], { env: process.env, encoding: 'utf8' });
  assert.match(out, /OK App: running \(fake-app\); tasks for Antigravity run in the app/);
});
