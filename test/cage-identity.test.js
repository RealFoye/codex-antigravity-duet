// Claude Cage 0.2.8 reports shared projects as paths, without any ID. These tests use its real
// answer shape in both directions: a project that is shared now is recognized, and a task or
// session from before a change never reaches another project. Only temporary folders and fake
// executables are used.
import { test, after, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Hub } from '../src/hub.js';
import { projectMismatch } from '../src/cage-binding.js';
import { replacePath } from '../src/paths.js';
import { ACCOUNT, sandbox, realShape, replaceFolder, taskId, controlToken, cleanUp } from './fixtures/cage-sandbox.mjs';

after(cleanUp);

const NOT_SHARED = /not inside any authorized shared project/;
const CHANGED = /Cage project binding changed/;
const REBOUND = /rebound to a different Cage project identity/;
const NOT_YOURS = /not accessible from this Cage project/;

/** A sandbox set up for Cage whose status answer lists `groups` (default: the first folder). */
function ready(label, dirs, groups) {
  const sb = sandbox(label, dirs);
  sb.useCage();
  sb.cage(realShape(groups ? groups(sb.dir) : [Object.values(sb.dir)[0]]));
  return sb;
}
const toClaude = (sb, cwd, prompt = 'HELLO') => sb.cli('delegate', '--to', 'claude', '--cwd', cwd, '--wait', '20', prompt);
function claudeTask(sb, cwd) {
  const r = toClaude(sb, cwd);
  assert.equal(r.code, 0, r.out);
  return taskId(r.out);
}
/** The follow-up is refused for `reason`, and Claude is not started for it. */
function refusesFollowUp(sb, id, reason) {
  const before = sb.launches().length;
  const r = sb.cli('followup', id, 'OLD_TASK_CONTINUES');
  assert.equal(r.code, 1, r.out);
  assert.match(r.out, reason);
  assert.equal(sb.launches().length, before, 'nothing may be started in Cage');
  assert.equal(sb.nativeClaudeCalls(), 0, 'and never the native Claude');
}
async function withSessions(sb, dirs, fn) {
  const open = [];
  try {
    for (const d of dirs) open.push(await sb.connect(d));
    await fn(...open);
  } finally { for (const s of open) await s.close(); }
}
async function codexTask(session, args = {}) {
  const r = await session.call('ask_codex', { prompt: 'SECRET_OF_ALPHA', wait_seconds: 20, ...args });
  assert.ok(!r.error, r.text);
  return { id: taskId(r.text), token: controlToken(r.text) };
}

describe('host -> Cage', { concurrency: 3 }, () => {
  test('a shared project without an ID is accepted, and the task can be continued', () => {
    const sb = ready('fwd-ok');
    fs.mkdirSync(path.join(sb.dir.alpha, 'src'));
    const id = claudeTask(sb, path.join(sb.dir.alpha, 'src'));
    const f = sb.cli('followup', id, '--wait', '20', 'AGAIN');
    assert.equal(f.code, 0, f.out);
    assert.match(f.out, /resume=cage-sess-acct-1/);

    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    const { cage } = db.getTask(id).meta;
    db.close();
    assert.equal(cage.projectId, null, 'no ID is made up');
    assert.equal(cage.projectRoot, sb.dir.alpha);
    assert.doesNotMatch(JSON.stringify(cage), /one@example\.com/, 'the account email is not stored');
    assert.ok(sb.launches().every((l) => l.cwd === path.join(sb.dir.alpha, 'src') && l.args[2] === ACCOUNT.id));
    assert.match(toClaude(sb, sb.dir.beta).out, NOT_SHARED);
  });

  test('unshared: refused, and still refused after the same path is shared again', () => {
    const sb = ready('fwd-revoke');
    const id = claudeTask(sb, sb.dir.alpha);
    sb.cage(realShape([sb.dir.beta]));
    refusesFollowUp(sb, id, NOT_SHARED);
    sb.cage(realShape([sb.dir.alpha]));
    refusesFollowUp(sb, id, CHANGED);
    claudeTask(sb, sb.dir.alpha); // a new task is fine
  });

  test('unsharing is noticed by a check of any other project too', () => {
    const sb = ready('fwd-revoke-other', undefined, (d) => [d.alpha, d.beta]);
    const id = claudeTask(sb, sb.dir.alpha);
    sb.cage(realShape([sb.dir.beta]));
    claudeTask(sb, sb.dir.beta);
    sb.cage(realShape([sb.dir.alpha, sb.dir.beta]));
    refusesFollowUp(sb, id, CHANGED);
  });

  test('another folder at the same path is another project, even if nobody saw the change', () => {
    const sb = ready('fwd-replace');
    const id = claudeTask(sb, sb.dir.alpha);
    replaceFolder(sb.dir.alpha);
    refusesFollowUp(sb, id, CHANGED);
  });

  test('a queued task checks the project again when it starts', () => {
    const sb = ready('fwd-queue');
    const id = claudeTask(sb, sb.dir.alpha);
    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    const queue = () => {
      const t = db.createTask({ from: 'codex', to: 'claude', title: 'queued', prompt: 'QUEUED', cwd: sb.dir.alpha, options: { backend: 'cage', start_at: Date.now() + 50 } });
      db.updateTask(t.id, { status: 'running', meta: { backend: 'cage', cage: db.getTask(id).meta.cage } });
      return t.id;
    };
    try {
      const same = queue();
      assert.equal(sb.cli('_run-claude', same).code, 0);
      assert.equal(db.getTask(same).status, 'done');
      const late = queue();
      replaceFolder(sb.dir.alpha);
      const before = sb.launches().length;
      assert.notEqual(sb.cli('_run-claude', late).code, 0);
      assert.match(db.getTask(late).error, CHANGED);
      assert.equal(sb.launches().length, before);
    } finally { db.close(); }
  });

  test('a shared path that became a link is refused: Cage would share the target by itself', () => {
    const sb = ready('fwd-link');
    const id = claudeTask(sb, sb.dir.alpha);
    replacePath(sb.dir.alpha, `${sb.dir.alpha}-old`);
    fs.symlinkSync(sb.dir.beta, sb.dir.alpha, process.platform === 'win32' ? 'junction' : 'dir');
    const before = sb.launches().length;
    for (const cwd of [sb.dir.alpha, sb.dir.beta]) assert.match(toClaude(sb, cwd).out, NOT_SHARED);
    assert.equal(sb.launches().length, before);
    refusesFollowUp(sb, id, NOT_SHARED);
  });

  test('a folder Cage could not mount is refused until it is mounted again', () => {
    const sb = ready('fwd-mount');
    const id = claudeTask(sb, sb.dir.alpha);
    sb.cage(realShape([sb.dir.alpha], { project_errors: [{ path: sb.dir.alpha, message: 'not connected' }] }));
    refusesFollowUp(sb, id, /not currently mounted/);
    sb.cage(realShape([sb.dir.alpha]));
    assert.equal(sb.cli('followup', id, '--wait', '20', 'AGAIN').code, 0, 'a mount error is not unsharing');
  });

  test('several folders: each belongs to the project, and an old task never gains a folder', () => {
    const sb = ready('fwd-multi', ['main', 'lib', 'extra'], (d) => [{ workspace: d.main, folders: [d.main, d.lib] }]);
    const { main, lib, extra } = sb.dir;
    const id = claudeTask(sb, lib);
    assert.match(toClaude(sb, extra).out, NOT_SHARED);
    sb.cage(realShape([{ workspace: main, name: 'renamed', folders: [main, lib] }]));
    assert.equal(sb.cli('followup', id, '--wait', '20', 'AGAIN').code, 0, 'a new name changes nothing');
    sb.cage(realShape([{ workspace: main, folders: [main, lib, extra] }]));
    refusesFollowUp(sb, id, /now also contains/);
    sb.cage(realShape([main, { workspace: extra, folders: [extra, lib] }]));
    refusesFollowUp(sb, id, /moved to another project/);
  });

  test('nested projects: the deepest one decides, and unsharing it does not hand its task to the outer one', () => {
    const sb = sandbox('fwd-nested', ['outer', 'outer/inner']);
    sb.useCage();
    const { outer, 'outer/inner': inner } = sb.dir;
    sb.cage(realShape([outer, inner]));
    const id = claudeTask(sb, inner);
    sb.cage(realShape([outer]));
    refusesFollowUp(sb, id, CHANGED);
  });

  test('a folder claimed by two projects is refused', () => {
    const sb = ready('fwd-ambiguous', ['one', 'two', 'both'], (d) => [{ workspace: d.one, folders: [d.one, d.both] }, { workspace: d.two, folders: [d.two, d.both] }]);
    assert.match(toClaude(sb, sb.dir.both).out, /More than one shared project/);
    claudeTask(sb, sb.dir.one);
  });

  test('a group cannot share a folder that Cage does not list as shared', () => {
    const sb = ready('fwd-group');
    sb.cage({ ...realShape([{ workspace: sb.dir.alpha, folders: [sb.dir.alpha, sb.dir.beta] }]), projects: [sb.dir.alpha] });
    assert.match(toClaude(sb, sb.dir.beta).out, NOT_SHARED);
    claudeTask(sb, sb.dir.alpha);
  });

  test('another account, or another login under the same account ID, cannot continue a task', () => {
    const sb = ready('fwd-account');
    const id = claudeTask(sb, sb.dir.alpha);
    const as = (account) => sb.cage(realShape([sb.dir.alpha], { accounts: [{ ...ACCOUNT, ...account }] }));
    as({ email: 'two@example.com' });
    refusesFollowUp(sb, id, /no longer signed in as the same user/);
    as({ id: 'acct-2' });
    refusesFollowUp(sb, id, /no longer present in Cage/);
    as({ status: 'changed' });
    refusesFollowUp(sb, id, /not usable for Claude Code/);
    as({ label: 'new label', name: 'new-name' });
    assert.equal(sb.cli('followup', id, '--wait', '20', 'AGAIN').code, 0, 'a new name changes nothing');
  });

  test('an explicit ID decides when Cage reports one', () => {
    const sb = ready('fwd-id');
    const noId = claudeTask(sb, sb.dir.alpha);
    const withId = (id) => {
      const s = realShape([sb.dir.alpha]);
      s.project_groups[0].id = id;
      sb.cage(s);
    };
    withId('g-1');
    refusesFollowUp(sb, noId, CHANGED);
    const id = claudeTask(sb, sb.dir.alpha);
    assert.equal(sb.cli('followup', id, '--wait', '20', 'AGAIN').code, 0);
    withId('g-2');
    refusesFollowUp(sb, id, CHANGED);
    sb.cage(realShape([sb.dir.alpha]));
    refusesFollowUp(sb, id, CHANGED);
    withId(sb.dir.alpha); // a path is not an ID
    refusesFollowUp(sb, id, CHANGED);
  });
});

describe('Cage -> host', { concurrency: 3 }, () => {
  test('sessions of one project share tasks and results; changing a task needs its token', async () => {
    const sb = ready('rev-share', undefined, (d) => [d.alpha, d.beta]);
    await withSessions(sb, [sb.dir.alpha, sb.dir.alpha, sb.dir.beta], async (a, b, other) => {
      const status = await a.call('project_status');
      assert.ok(!status.error, status.text);
      assert.match(status.text, /^Project: alpha/);
      const t = await codexTask(a);
      assert.match((await b.call('task_list')).text, new RegExp(t.id));
      assert.match((await b.call('task_wait', { task_id: t.id, wait_seconds: 0 })).text, /SECRET_OF_ALPHA/);

      const noToken = await b.call('task_followup', { task_id: t.id, prompt: 'x' });
      assert.ok(noToken.error);
      assert.match(noToken.text, /control_token/);
      assert.ok((await b.call('task_cancel', { task_id: t.id })).error);
      for (const allow of [{ allow_edits: true }, { isolate: true }, { check: 'npm test' }]) {
        assert.ok((await a.call('ask_codex', { prompt: 'x', ...allow })).error, 'calls from Cage stay read-only');
      }
      const mine = await a.call('task_followup', { task_id: t.id, prompt: 'MORE', control_token: t.token, wait_seconds: 20 });
      assert.ok(!mine.error, mine.text);

      assert.doesNotMatch((await other.call('task_list')).text, new RegExp(t.id));
      for (const [name, args] of [['task_wait', { wait_seconds: 0 }], ['task_followup', { prompt: 'x', control_token: t.token }], ['task_cancel', { control_token: t.token }]]) {
        const r = await other.call(name, { task_id: t.id, ...args });
        assert.ok(r.error);
        assert.match(r.text, NOT_YOURS);
      }
    });
  });

  test('unshared, then shared again: old sessions stop and old results stay closed', async () => {
    const sb = ready('rev-revoke');
    await withSessions(sb, [sb.dir.alpha], async (old) => {
      const t = await codexTask(old);
      sb.cage(realShape([sb.dir.beta]));
      assert.match((await old.call('project_status')).text, /no longer an authorized mounted project/);
      sb.cage(realShape([sb.dir.alpha]));
      const again = await old.call('task_wait', { task_id: t.id, wait_seconds: 0 });
      assert.ok(again.error);
      assert.match(again.text, REBOUND);
      await withSessions(sb, [sb.dir.alpha], async (fresh) => {
        assert.ok(!(await fresh.call('project_status')).error);
        assert.doesNotMatch((await fresh.call('task_list')).text, new RegExp(t.id));
        const r = await fresh.call('task_followup', { task_id: t.id, prompt: 'x', control_token: t.token });
        assert.ok(r.error);
        assert.match(r.text, NOT_YOURS);
      });
    });
  });

  test('another folder at the same path: old sessions stop, also one that had not made a call yet', async () => {
    const sb = ready('rev-replace');
    await withSessions(sb, [sb.dir.alpha, sb.dir.alpha], async (used, unused) => {
      const t = await codexTask(used);
      replaceFolder(sb.dir.alpha);
      for (const s of [used, unused]) {
        const r = await s.call('task_list');
        assert.ok(r.error);
        assert.match(r.text, REBOUND);
      }
      await withSessions(sb, [sb.dir.alpha], async (fresh) => {
        const r = await fresh.call('task_wait', { task_id: t.id, wait_seconds: 0 });
        assert.ok(r.error);
        assert.match(r.text, NOT_YOURS);
      });
    });
  });

  for (const [change, make, reason] of [
    ['is unshared', (sb) => sb.cage(realShape([sb.dir.beta])), /no longer an authorized mounted project/],
    // Windows does not let a folder be replaced while an agent is working in it.
    ...(process.platform === 'win32' ? [] : [['is replaced', (sb) => replaceFolder(sb.dir.alpha), REBOUND]]),
  ]) {
    test(`a result is held back if the project ${change} while waiting for it`, async () => {
      const sb = ready(`rev-wait-${change.split(' ')[1]}`);
      await withSessions(sb, [sb.dir.alpha], async (s) => {
        const t = await s.call('ask_codex', { prompt: 'SLOW SECRET_OF_ALPHA', wait_seconds: 0 });
        const waiting = s.call('task_wait', { task_id: taskId(t.text), wait_seconds: 3 });
        await new Promise((r) => setTimeout(r, 700));
        make(sb);
        const r = await waiting;
        await sb.cli('cancel', taskId(t.text));
        assert.ok(r.error, r.text);
        assert.match(r.text, reason);
        assert.doesNotMatch(r.text, /SECRET_OF_ALPHA/);
      });
    });
  }

  test('several folders: one project to look at, but tasks are changed from their own folder', async () => {
    const sb = ready('rev-multi', ['main', 'lib', 'extra'], (d) => [{ workspace: d.main, folders: [d.main, d.lib] }, d.extra]);
    const { main, lib, extra } = sb.dir;
    await withSessions(sb, [main, lib, extra], async (a, b, other) => {
      const t = await codexTask(b);
      const seen = await a.call('task_wait', { task_id: t.id, wait_seconds: 0 });
      assert.match(seen.text, /SECRET_OF_ALPHA/);
      assert.match(seen.text, /Folder: lib \(in this project\)/);
      const change = await a.call('task_followup', { task_id: t.id, prompt: 'x', control_token: t.token });
      assert.ok(change.error);
      assert.match(change.text, /another folder of this project/);
      assert.match((await other.call('task_wait', { task_id: t.id, wait_seconds: 0 })).text, NOT_YOURS);

      // `lib` moves to the project of `extra`: neither project can read the old task.
      sb.cage(realShape([main, { workspace: extra, folders: [extra, lib] }]));
      for (const s of [a, other]) assert.match((await s.call('task_wait', { task_id: t.id, wait_seconds: 0 })).text, NOT_YOURS);
      assert.match((await b.call('task_list')).text, REBOUND);
    });
  });

  test('a delegated Claude task blocks handing work back from every folder of its project', async () => {
    const sb = ready('rev-loop', ['main', 'lib'], (d) => [{ workspace: d.main, folders: [d.main, d.lib] }]);
    await withSessions(sb, [sb.dir.main], async (s) => {
      const id = taskId(sb.cli('delegate', '--to', 'claude', '--cwd', sb.dir.lib, 'CAGE_SLOW').out);
      try {
        const r = await s.call('ask_codex', { prompt: 'x' });
        assert.ok(r.error);
        assert.match(r.text, /Reverse delegation is blocked/);
      } finally { sb.cli('cancel', id); }
    });
  });

  test('nested projects: separate tasks, and an unshared inner project does not live on in the outer one', async () => {
    const sb = sandbox('rev-nested', ['outer', 'outer/inner']);
    sb.useCage();
    const { outer, 'outer/inner': inner } = sb.dir;
    sb.cage(realShape([outer, inner]));
    await withSessions(sb, [outer, inner], async (o, i) => {
      const t = await codexTask(i);
      assert.match((await o.call('task_wait', { task_id: t.id, wait_seconds: 0 })).text, NOT_YOURS);
      sb.cage(realShape([outer]));
      assert.match((await i.call('task_list')).text, /no longer an authorized mounted project/);
      await withSessions(sb, [inner], async (fresh) => {
        assert.match((await fresh.call('ask_codex', { prompt: 'x' })).text, /no longer an authorized mounted project/);
      });
    });
  });

  test('with an ID: a folder below the project is refused before anything starts, and a stopped environment too', async () => {
    const sb = ready('rev-id');
    const withId = (extra) => {
      const s = realShape([sb.dir.alpha], extra);
      s.project_groups[0].id = 'g-1';
      sb.cage(s);
    };
    withId();
    const below = path.join(sb.dir.alpha, 'src');
    fs.mkdirSync(below);
    await withSessions(sb, [sb.dir.alpha, below], async (s, sub) => {
      const r = await sub.call('ask_codex', { prompt: 'x' });
      assert.ok(r.error);
      assert.match(r.text, /only a folder above it/);
      assert.equal((await s.call('task_list')).text, 'No tasks in this project.');
      withId({ vm_running: false, ready: false });
      assert.match((await s.call('project_status')).text, /no longer an authorized mounted project/);
    });
  });

  test('not mounted, stopped, locked or without a project list: refused, and not taken for unsharing', async () => {
    const sb = ready('rev-state');
    await withSessions(sb, [sb.dir.alpha], async (s) => {
      const t = await codexTask(s);
      for (const [extra, reason] of [
        [{ project_errors: [{ path: sb.dir.alpha, message: 'x' }] }, /no longer an authorized mounted project/],
        [{ vm_running: false, ready: false }, /no longer an authorized mounted project/],
        [{ account_locked: true }, /locked/],
        [{ unreachable: true }, /Cannot verify project authorization/],
      ]) {
        sb.cage(realShape([sb.dir.alpha], extra));
        const r = await s.call('task_wait', { task_id: t.id, wait_seconds: 0 });
        assert.ok(r.error, JSON.stringify(extra));
        assert.match(r.text, reason);
      }
      sb.cage(realShape([sb.dir.alpha]));
      assert.match((await s.call('task_wait', { task_id: t.id, wait_seconds: 0 })).text, /SECRET_OF_ALPHA/);
    });
  });
});

test('a folder added to the project is noticed even if its disk gives it no identity', () => {
  const folder = (p, key, since = `s-${p}`) => ({ path: p, key, since });
  const project = (...folders) => ({ id: null, root: '/a', roots: folders.map((f) => f.path), directory: { workspace: folder('/a', '1'), root: folder('/a', '1'), folders } });
  const stored = (...folders) => ({ projectRoot: '/a', projectId: null, projectDirectory: project(...folders).directory });
  const a = folder('/a', '1');
  assert.match(projectMismatch(stored(a), project(a, folder('/b', '2'))), /now also contains \/b/);
  assert.match(projectMismatch(stored(a), project(a, folder('/b', null))), /now also contains \/b/);
  assert.equal(projectMismatch(stored(a, folder('/b', '2')), project(a, folder('/b', null))), null, 'a known folder on an unplugged disk');
  assert.match(projectMismatch(stored(a, folder('/b', '2')), project(a, folder('/b', null, 'later'))), /now also contains \/b/, 'unshared and shared again meanwhile');
});

// Not a feature: this records what 0.2.8 does not let duet tell apart. If it starts failing because
// Cage reports an ID for each share, the ID decides and this test should go.
test('known gap: the same folder unshared and shared again between two checks looks unchanged', () => {
  const sb = ready('gap');
  const id = claudeTask(sb, sb.dir.alpha);
  const before = JSON.stringify(realShape([sb.dir.alpha]));
  sb.cage(realShape([]));
  sb.cage(realShape([sb.dir.alpha]));
  assert.equal(fs.readFileSync(sb.env.FAKE_CAGE_STATE, 'utf8'), before);
  assert.equal(sb.cli('followup', id, '--wait', '20', 'AGAIN').code, 0);
});
