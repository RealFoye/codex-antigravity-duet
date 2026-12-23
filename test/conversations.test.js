// Where a handed-over task runs: in the caller's own project, and in the conversation the two agents
// already have there. Fake apps and CLIs in a throwaway HOME.
import { test, before, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { sandbox, realShape, taskId, controlToken, cleanUp } from './fixtures/cage-sandbox.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixture = (name) => path.join(ROOT, 'test', 'fixtures', name);
const HOME = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'duet-conv-')));
const DAEMON = path.join(HOME, 'ag-daemon');
const PROJECTS = path.join(HOME, '.gemini', 'config', 'projects');
let app;
let tasks;
let hubMod;

/** A new project folder (a git repository, so that isolate works too). */
function project(name) {
  const dir = path.join(HOME, 'Desktop', name);
  fs.mkdirSync(dir, { recursive: true });
  const git = (...a) => execFileSync('git', ['-C', dir, '-c', 'user.email=test@example.com', '-c', 'user.name=test', ...a]);
  git('init', '-q');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  return dir;
}
async function appCall(method, body = {}) {
  const d = JSON.parse(fs.readFileSync(path.join(DAEMON, fs.readdirSync(DAEMON).find((x) => x.endsWith('.json'))), 'utf8'));
  const r = await fetch(`http://127.0.0.1:${d.httpPort}/x/${method}`, { method: 'POST', headers: { 'x-codeium-csrf-token': d.csrfToken }, body: JSON.stringify(body) });
  return r.json();
}
/** Ask and wait. */
async function asked(opts) {
  const t = await tasks.ask({ from: 'codex', to: 'antigravity', prompt: 'Look', ...opts });
  return tasks.waitFor(t.id, 20);
}
async function done(opts) {
  const t = await asked(opts);
  assert.equal(t.status, 'done', t.error);
  return t;
}

before(async () => {
  Object.assign(process.env, {
    HOME,
    DUET_HOME: path.join(HOME, '.duet'),
    DUET_AG_DAEMON_DIR: DAEMON,
    DUET_CODEX_BIN: fixture('fake-codex.mjs'),
    DUET_AGY_BIN: fixture('fake-agy.mjs'),
    DUET_CLAUDE_BIN: path.join(HOME, 'no-claude'),
    DUET_CAGE_BIN: path.join(HOME, 'no-cage'),
  });
  for (const k of ['CODEX_HOME', 'DUET_DELEGATED', 'DUET_AG_BACKEND', 'DUET_MAX_ROUNDS', 'FAKE_CODEX_NO_THREAD']) delete process.env[k];
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  fs.mkdirSync(PROJECTS, { recursive: true });
  app = spawn(process.execPath, [fixture('fake-ag-app.mjs'), DAEMON, PROJECTS], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((resolve, reject) => {
    app.stdout.on('data', (c) => { if (String(c).includes('READY')) resolve(); });
    app.on('exit', (code) => reject(new Error(`fake app exited ${code}`)));
  });
  tasks = await import('../src/tasks.js');
  hubMod = await import('../src/hub.js');
});

after(() => {
  app?.kill();
  hubMod?.closeHub();
  cleanUp();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

describe('one conversation per project', { concurrency: 2 }, () => {
  test('a later request goes on in the same conversation, as a request of its own', async () => {
    const cwd = project('again');
    const a = await done({ cwd, prompt: 'First', allow_edits: true, check: 'node --test' });
    const b = await done({ cwd, prompt: 'Second' });
    assert.equal(b.external_id, a.external_id);
    assert.match(b.result, /messages=2/);
    assert.match(b.result, /Files may have changed since then[\s\S]*Second/, 'the other agent is told not to rely on old reads');
    assert.match(b.result, /This is a read-only task/, 'what the first request allowed does not carry over');
    assert.match(b.result, /preset=AGENT_PERMISSION_PRESET_REQUEST_REVIEW/);
    assert.equal(b.options.allow_edits, false);
    assert.equal(b.options.check, undefined);
    assert.equal(b.prompt, 'Second', 'the task list shows what was asked');
    const text = tasks.describe(b);
    assert.match(text, new RegExp(`goes on in the one of ${a.id}`));
    assert.match(text, /Round: 1 of 5 for this request/);

    const f = await tasks.waitFor((await tasks.followUp({ from: 'codex', taskId: b.id, prompt: 'More' })).id, 20);
    assert.equal(f.external_id, a.external_id);
    assert.match(tasks.describe(f), /Round: 2 of 5 for this request/);
    assert.equal((await done({ cwd, prompt: 'Third' })).external_id, a.external_id, 'also after a follow-up');
  });

  test('another folder, another caller, or new_conversation: a conversation of its own, in the right project', async () => {
    const cwd = project('mine');
    const other = project('other');
    const a = await done({ cwd });
    const b = await done({ cwd: other });
    assert.notEqual(b.external_id, a.external_id);
    assert.equal(b.meta.ag_project.name, 'other');
    assert.equal(b.meta.ag_project.created, true, 'a project the app does not have yet is added');
    assert.notEqual((await done({ cwd, from: 'claude' })).external_id, a.external_id);
    const fresh = await done({ cwd, new_conversation: true });
    assert.notEqual(fresh.external_id, a.external_id);
    assert.equal(fresh.parent_id, null);
    assert.equal((await done({ cwd })).external_id, fresh.external_id, 'the latest one is used from then on');
  });

  test('a busy conversation is left alone, also when two requests come at once', async () => {
    const cwd = project('busy');
    const a = await done({ cwd });
    const two = await Promise.all([asked({ cwd, prompt: 'SLOW one' }), asked({ cwd, prompt: 'SLOW two' })]);
    assert.deepEqual(two.map((t) => t.status), ['done', 'done']);
    assert.equal(two.filter((t) => t.external_id === a.external_id).length, 1);

    const slow = await tasks.ask({ from: 'codex', to: 'antigravity', cwd, prompt: 'SLOW three' });
    await assert.rejects(tasks.followUp({ from: 'codex', taskId: two.find((t) => t.external_id === slow.options.session_id).id, prompt: 'x' }), /still running in this conversation/);
    await tasks.waitFor(slow.id, 20);
  });

  test('while a fresh conversation is running, nothing goes back to the one it replaced', async () => {
    const cwd = project('fresh');
    const old = await done({ cwd });
    const fresh = await tasks.ask({ from: 'codex', to: 'antigravity', cwd, prompt: 'SLOW fresh', new_conversation: true });
    const during = await done({ cwd, prompt: 'Meanwhile' });
    assert.notEqual(during.external_id, old.external_id);
    assert.equal((await tasks.waitFor(fresh.id, 20)).status, 'done');
    const later = await done({ cwd, prompt: 'Later' });
    assert.equal(later.external_id, during.external_id, 'the latest one is used from then on');
  });

  test('after a failure, or when the conversation was deleted in the app, a new one starts', async () => {
    const cwd = project('gone');
    const a = await done({ cwd });
    await appCall('FakeDelete', { cascadeId: a.external_id });
    const b = await done({ cwd, prompt: 'After deleting' });
    assert.notEqual(b.external_id, a.external_id);
    assert.doesNotMatch(b.result, /A new request in this conversation/);
    assert.doesNotMatch(tasks.describe(b), /goes on in|Follows up/);
    const failed = await asked({ cwd, prompt: 'PLEASE FAIL' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.external_id, b.external_id);
    assert.notEqual((await done({ cwd })).external_id, b.external_id);
  });

  test('isolated work keeps its own conversation', async () => {
    const cwd = project('isolated');
    const a = await done({ cwd });
    const iso = await done({ cwd, isolate: true });
    assert.notEqual(iso.external_id, a.external_id);
    assert.equal((await done({ cwd })).external_id, a.external_id, 'and nothing else goes on in it');
    tasks.discardTask(iso.id);
    const plain = path.join(HOME, 'Desktop', 'no-git');
    fs.mkdirSync(plain);
    const b = await done({ cwd: plain });
    assert.equal((await asked({ cwd: plain, isolate: true }).catch(() => ({ status: 'failed' }))).status, 'failed', 'no git repository to isolate');
    assert.equal((await done({ cwd: plain })).external_id, b.external_id, 'an isolated task that could not start changes nothing');
  });

  test('Codex: the same thread, or a new one if it is gone', async () => {
    const cwd = project('codex');
    const ask = { from: 'antigravity', to: 'codex', cwd };
    const a = await done(ask);
    const b = await done({ ...ask, prompt: 'Second' });
    assert.match(b.result, new RegExp(`resume=${a.external_id}`));
    process.env.FAKE_CODEX_NO_THREAD = a.external_id;
    try {
      const c = await done({ ...ask, prompt: 'Third' });
      assert.match(c.result, /resume=no/);
      assert.equal(c.parent_id, null);
    } finally { delete process.env.FAKE_CODEX_NO_THREAD; }
  });

  test('the ask_ tools do this by default', async () => {
    const cwd = project('tools');
    const client = new Client({ name: 't', version: '0' });
    await client.connect(new StdioClientTransport({ command: process.execPath, args: [path.join(ROOT, 'bin', 'duet.js'), 'mcp', '--as', 'codex'], env: process.env, stderr: 'pipe' }));
    const ask = async (args) => (await client.callTool({ name: 'ask_antigravity', arguments: { cwd, wait_seconds: 20, model: 'model-a-low', ...args } })).content[0].text;
    const conv = (s) => s.match(/conv=(app-conv-\d+)/)?.[1] || assert.fail(s);
    try {
      const a = conv(await ask({ prompt: 'One' }));
      assert.equal(conv(await ask({ prompt: 'Two' })), a);
      assert.notEqual(conv(await ask({ prompt: 'Three', new_conversation: true })), a);
    } finally { await client.close(); }
  });
});

describe('from Cage: the project the call names', { concurrency: 4 }, () => {
  /** `alpha` is the caller's project; `beta` is the one selected in Cage's window. */
  async function withSession(label, fn, shared = (d) => [d.beta, d.alpha], prepare = () => {}) {
    const sb = sandbox(label, ['alpha', 'beta', 'private']);
    prepare(sb);
    sb.useCage();
    sb.cage(realShape(shared(sb.dir)));
    const s = await sb.connect(sb.dir.alpha, { selected: sb.dir.beta });
    const ok = async (name, args) => {
      const r = await s.call(name, args);
      assert.ok(!r.error, r.text);
      return r.text;
    };
    try { await fn(sb, s, ok); } finally { await s.close(); }
  }
  const cwdOf = (text) => text.match(/cwd=(\S+)/)?.[1] || assert.fail(text);

  test('the task runs there, not in the project selected in Cage', async () => {
    await withSession('conv-place', async (sb, s, ok) => {
      const text = await ok('ask_codex', { prompt: 'x', wait_seconds: 20 });
      assert.equal(cwdOf(text), sb.dir.alpha);
      assert.match(await ok('project_status'), /^Project: alpha/);
      const id = taskId(text);
      assert.match(await ok('task_list'), new RegExp(id));
      assert.doesNotMatch(await ok('task_list', { project: sb.dir.beta }), new RegExp(id));
      assert.match((await s.call('task_wait', { project: sb.dir.beta, task_id: id })).text, /not accessible from this Cage project/);
    });
  });

  test('a call without a project, or with one that is not shared, starts nothing', async () => {
    await withSession('conv-refuse', async (sb, s, ok) => {
      fs.mkdirSync(path.join(sb.dir.alpha, 'src'));
      fs.symlinkSync(sb.dir.alpha, path.join(sb.home, 'link'), process.platform === 'win32' ? 'junction' : 'dir');
      for (const [project, reason] of [
        [undefined, /project/],
        ['', /absolute path/],
        ['alpha', /absolute path/],
        [sb.dir.private, /no longer an authorized mounted project/],
        [path.join(sb.dir.alpha, 'src'), /only a folder above it/],
      ]) {
        const r = await s.call('ask_codex', { prompt: 'x', project });
        assert.ok(r.error, String(project));
        assert.match(r.text, reason);
      }
      for (const project of [sb.dir.alpha, sb.dir.beta]) assert.equal(await ok('task_list', { project }), 'No tasks in this project.');
    });
  });

  test('the answer does not tell what is at a path that is not shared', async () => {
    await withSession('conv-probe', async (sb, s) => {
      const at = (name) => path.join(sb.home, name);
      fs.writeFileSync(at('file'), 'x');
      const link = (target, name) => { fs.symlinkSync(target, at(name), process.platform === 'win32' ? 'junction' : 'dir'); return at(name); };
      const paths = [sb.dir.private, at('nowhere'), at('file'), link(sb.dir.private, 'to-private'), link(sb.dir.alpha, 'to-shared'), link(sb.dir.beta, 'to-selected')];
      const answers = async () => new Set(await Promise.all(paths.map(async (project) => {
        const r = await s.call('project_status', { project });
        assert.ok(r.error, project);
        return r.text;
      })));
      const [refusal, ...others] = await answers();
      assert.deepEqual(others, [], 'one and the same refusal');
      assert.match(refusal, /no longer an authorized mounted project/);
      const below = ['src', 'nothing'].map((d) => path.join(sb.dir.alpha, d));
      fs.mkdirSync(below[0]);
      const [a, b] = await Promise.all(below.map((project) => s.call('project_status', { project })));
      assert.equal(a.text, b.text);
      sb.cage(realShape([sb.dir.beta, sb.dir.alpha], { account_locked: true }));
      const locked = [...await answers()];
      assert.equal(locked.length, 1);
      assert.match(locked[0], /locked/);
    });
  });

  test('a path is the same project however it is spelled, where the system ignores case', async () => {
    const { pathKey } = await import('../src/cage-mcp.js');
    for (const p of ['darwin', 'win32']) assert.equal(pathKey('/Users/me/Caf\u00e9', p), pathKey('/users/ME/cafe\u0301', p));
    assert.notEqual(pathKey('/home/me/App', 'linux'), pathKey('/home/me/app', 'linux'));
  });

  test('a link in the shared folder does not tell what is outside it either', async () => {
    const { resolveScopedCwd } = await import('../src/cage-mcp.js');
    const base = fs.realpathSync(fs.mkdtempSync(path.join(HOME, 'links-')));
    const root = path.join(base, 'shared');
    fs.mkdirSync(path.join(root, 'src', 'deep'), { recursive: true });
    fs.mkdirSync(path.join(base, 'private', 'there'), { recursive: true });
    fs.writeFileSync(path.join(base, 'private', 'file'), '');
    const link = (name, target) => fs.symlinkSync(target, path.join(root, name), process.platform === 'win32' ? 'junction' : undefined);
    const answer = (name) => { try { return resolveScopedCwd(root, name); } catch (e) { return e.message.replace(name, 'NAME'); } };
    const refused = 'Path "NAME" resolves outside the bound project via symlink; access denied.';
    const targets = { dir: path.join(base, 'private'), file: path.join(base, 'private', 'file'), none: path.join(base, 'private', 'none') };
    // On the way back into the project, a folder outside must not show whether it exists.
    if (process.platform !== 'win32') Object.assign(targets, { back: '../private/there/../../shared/src', backnone: '../private/none/../../shared/src', loop: 'loop' });
    for (const [name, target] of Object.entries(targets)) {
      link(name, target);
      assert.equal(answer(name), refused, name);
    }
    assert.equal(answer('dir/there'), refused);
    link('inside', path.join(root, 'src'));
    assert.equal(answer('inside/deep'), path.join(root, 'src', 'deep'));
    assert.equal(answer('src'), path.join(root, 'src'));
    assert.match(answer('nothing'), /does not exist inside/);
  });

  test('the caller\'s token leads back to its conversation; nobody else gets into it', async () => {
    await withSession('conv-token', async (sb, s, ok) => {
      const first = await ok('ask_codex', { prompt: 'One', wait_seconds: 20 });
      const token = controlToken(first);
      const again = await ok('ask_codex', { prompt: 'Two', control_token: token, wait_seconds: 20 });
      assert.match(again, /resume=(?!no)\S+/);
      assert.equal(controlToken(again), token);
      assert.match(again, new RegExp(`goes on in the one of ${taskId(first)}`));

      // The same token serves for the other agent, which has no conversation here yet.
      const ag = await ok('ask_antigravity', { prompt: 'Three', control_token: token, wait_seconds: 20 });
      assert.doesNotMatch(ag, /goes on in the one of/);
      assert.match(await ok('ask_antigravity', { prompt: 'Four', control_token: token, wait_seconds: 20 }), new RegExp(`goes on in the one of ${taskId(ag)}`));

      const stranger = await ok('ask_codex', { prompt: 'Five', wait_seconds: 20 });
      assert.match(stranger, /resume=no/);
      assert.notEqual(controlToken(stranger), token);
      for (const args of [{ control_token: `ct_${'0'.repeat(32)}` }, { control_token: token, project: sb.dir.beta }]) {
        const r = await s.call('ask_codex', { prompt: 'x', ...args });
        assert.ok(r.error);
        assert.match(r.text, /not from a task of this project/);
      }
    });
  });

  test('the user picks the model for every task: nothing starts without it, and a pick holds for that task only', async () => {
    await withSession('conv-model', async (sb, s, ok) => {
      assert.equal(sb.cli('model', '--for', 'codex', 'gpt-other', '--effort', 'xhigh').code, 0);
      const asks = async (args) => {
        const text = await ok('ask_codex', { prompt: 'x', wait_seconds: 20, ...args });
        assert.match(text, /^NOT STARTED/);
        return text;
      };
      const list = await asks({ model: undefined });
      assert.match(list, /ask which model and thinking level[\s\S]*cli-model[\s\S]*gpt-other[\s\S]*thinking levels: low, medium, high, xhigh/);
      assert.doesNotMatch(list, /current choice/, 'the choice saved on the host is not used here, so it is not shown');
      assert.match(await asks({ model: 'cli-model' }), /thinking level is missing\. cli-model offers: low, medium, high\./);
      assert.match(await ok('ask_antigravity', { prompt: 'x', model: undefined }), /^NOT STARTED[\s\S]*agy-model-a-high/);
      assert.equal(await ok('task_list'), 'No tasks in this project.');

      const first = await ok('ask_codex', { prompt: 'One', model: 'cli-model', effort: 'high', wait_seconds: 20 });
      assert.match(first, /model=cli-model effort=high/);
      const control_token = controlToken(first);
      assert.match(await asks({ model: undefined, control_token }), /The last task here used: cli-model, thinking high\./, 'asked again, also in the same conversation');
      const more = await ok('task_followup', { task_id: taskId(first), prompt: 'More', control_token, wait_seconds: 20 });
      assert.match(more, /model=cli-model effort=high/, 'a follow-up keeps the pick, not the choice saved on the host');
      assert.match(await ok('ask_codex', { prompt: 'Two', control_token, wait_seconds: 20 }), /resume=(?!no)\S+ model=cli-model effort=low/, 'default means the default, not the last pick');
      assert.match(sb.cli('models', '--for', 'codex').out, /current choice: gpt-other, thinking xhigh/, 'the saved choice is not touched');

      const wrong = await s.call('ask_codex', { prompt: 'x', model: 'nope', effort: 'low' });
      assert.ok(wrong.error);
      assert.match(wrong.text, /"nope" is not available/);
    });
  });

  test('the thinking level is also asked when Codex\'s model list cannot be read', async () => {
    await withSession('conv-nolist', async (sb, s, ok) => {
      const r = await ok('ask_codex', { prompt: 'x', model: 'some-model' });
      assert.match(r, /^NOT STARTED\. The thinking level is missing\. The levels some-model offers could not be read\./);
      assert.equal(await ok('task_list'), 'No tasks in this project.');
    }, undefined, (sb) => { sb.env.DUET_CODEX_BIN = path.join(sb.home, 'no-codex'); });
  });

  test('a delegated Claude task cannot hand work back by naming another project', async () => {
    await withSession('conv-loop', async (sb, s) => {
      const id = taskId(sb.cli('delegate', '--to', 'claude', '--cwd', sb.dir.beta, 'CAGE_SLOW').out);
      try {
        const r = await s.call('ask_codex', { prompt: 'x' });
        assert.ok(r.error);
        assert.match(r.text, /Reverse delegation is blocked/);
      } finally { sb.cli('cancel', id); }
    });
  });
});

test('Codex -> Claude in Cage: the same session, or a new one once the project was shared anew', () => {
  const sb = sandbox('conv-claude');
  sb.useCage();
  sb.cage(realShape([sb.dir.alpha]));
  const ask = () => {
    const code = `const { ask, waitFor } = await import(${JSON.stringify(new URL('../src/tasks.js', import.meta.url).href)});
      const t = await waitFor((await ask({ from: 'codex', to: 'claude', cwd: ${JSON.stringify(sb.dir.alpha)}, prompt: 'x' })).id, 20);
      console.log(JSON.stringify({ status: t.status, error: t.error, result: t.result }));`;
    const r = JSON.parse(execFileSync(process.execPath, ['--disable-warning=ExperimentalWarning', '--input-type=module', '-e', code], { env: sb.env, encoding: 'utf8' }));
    assert.equal(r.status, 'done', r.error);
    return r.result;
  };
  assert.match(ask(), /resume=no/);
  assert.match(ask(), /resume=cage-sess-acct-1/);
  sb.cage(realShape([sb.dir.beta]));
  sb.cli('delegate', '--to', 'claude', '--cwd', sb.dir.beta, '--wait', '20', 'x'); // duet sees that alpha is not shared
  sb.cage(realShape([sb.dir.alpha]));
  assert.match(ask(), /resume=no/);
});
