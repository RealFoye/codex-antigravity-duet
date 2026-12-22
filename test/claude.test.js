// Claude Code as a third agent: any two of Codex, Antigravity and Claude, or all three.
// Uses a fake `claude` with the output format of the real one.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-claude-'));
const WORK = path.join(HOME, 'proj');
const env = {
  ...process.env,
  HOME,
  DUET_CODEX_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'),
  DUET_AGY_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs'),
  DUET_CLAUDE_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs'),
  DUET_CAGE_BIN: path.join(HOME, 'no-cage'),
  DUET_AG_DAEMON_DIR: path.join(HOME, 'no-app'),
  DUET_SKIP_SERVER_CHECK: '1',
};
for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED', 'DUET_MAX_ROUNDS', 'DUET_QUOTA_STOP_PCT']) delete env[k];
const run = (...args) => { const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 90000 }); return { out: r.stdout + r.stderr, code: r.status }; };
const git = (...a) => execFileSync('git', ['-C', WORK, ...a], { encoding: 'utf8' });
let tasks;
let hub;

async function toolsOf(as) {
  const client = new Client({ name: 't', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--as', as], env, stderr: 'pipe' }));
  try { return (await client.listTools()).tools.map((t) => t.name).filter((n) => /^ask_/.test(n)).sort(); } finally { await client.close(); }
}

before(async () => {
  Object.assign(process.env, env);
  for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED']) delete process.env[k];
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  fs.mkdirSync(WORK, { recursive: true });
  git('init', '-q');
  git('config', 'user.email', 'test@example.com');
  git('config', 'user.name', 'test');
  fs.writeFileSync(path.join(WORK, 'a.txt'), 'a\n');
  git('add', '.');
  git('commit', '-qm', 'init');
  tasks = await import('../src/tasks.js');
  hub = (await import('../src/hub.js')).hub();
});
after(async () => {
  (await import('../src/hub.js')).closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test('install sets duet up for the agents chosen, adding it to Claude Code without touching CLAUDE.md', async () => {
  fs.mkdirSync(path.join(HOME, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), '# my rules\n');
  const { out, code } = run('install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native');
  assert.equal(code, 0, out);
  assert.match(out, /Setting duet up for: Codex, Antigravity, Claude/);
  assert.match(out, /Claude Code: duet MCP server added \(user scope, in ~\/\.claude\.json; your CLAUDE\.md is not touched\)/);
  const def = JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')).mcpServers.duet;
  assert.deepEqual(def.args.slice(-3), ['mcp', '--as', 'claude']);
  assert.equal(fs.readFileSync(path.join(HOME, '.claude', 'CLAUDE.md'), 'utf8'), '# my rules\n');
  assert.match(fs.readFileSync(path.join(HOME, '.codex', 'AGENTS.md'), 'utf8'), /## duet: Antigravity and Claude bridge/);
  const v = run('verify');
  assert.equal(v.code, 0, v.out);
  assert.match(v.out, /OK    Claude Code: duet MCP server: starts and offers ask_codex/);
  assert.match(run('status').out, /OK CLI: 0\.0\.0-fake \(Claude Code\)[\s\S]*OK duet MCP server in Claude Code/);
});

test('each app gets tools for the others that are set up: all three, or any two', async () => {
  assert.deepEqual(await toolsOf('codex'), ['ask_antigravity', 'ask_claude']);
  assert.deepEqual(await toolsOf('antigravity'), ['ask_claude', 'ask_codex']);
  assert.deepEqual(await toolsOf('claude'), ['ask_antigravity', 'ask_codex']);
  assert.equal(run('install', '--agents', 'codex,claude').code, 0);
  assert.deepEqual(await toolsOf('codex'), ['ask_claude']);
  assert.deepEqual(await toolsOf('claude'), ['ask_codex']);
  assert.ok(!fs.existsSync(path.join(HOME, '.gemini', 'config', 'plugins', 'duet')), 'Antigravity is left out');
  assert.equal(run('install').code, 0, 'without --agents the current choice is kept');
  assert.deepEqual(await toolsOf('codex'), ['ask_claude']);
  assert.equal(run('install', '--agents', 'codex,antigravity,claude').code, 0);
});

test('a task for Claude runs headless in plan mode, reports tokens, limits and the model used, and follow-ups resume it', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, prompt: 'Review the folder' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.match(t.result, /mode=plan prompts=none disallowed=mcp__duet fallback=none delegated=1/);
  assert.match(t.result, /name=\[Codex\] Review the folder/);
  assert.match(t.result, /SYS<<\[duet task t_[0-9a-f]+\] This task was handed to you by Codex[\s\S]*read-only/);
  assert.match(t.result, /PROMPT<<Review the folder>>/);
  assert.equal(t.external_id, 'claude-sess-1');
  const d = tasks.describe(t);
  assert.match(d, /Claude Code session: claude-sess-1/);
  assert.match(d, /Tokens: 5,060 \(in 5,010, of which cached 4,000; out 50\); Claude Code's cost estimate: \$0\.01/);
  assert.match(d, /Model used: claude-sonnet-5-5/);
  assert.match(d, /Claude limits: 5-hour limit 20% used \(resets (\d{4}-\d\d-\d\d )?\d\d:\d\d\), weekly limit 10% used/);
  assert.match(d, /Shown in: Claude Code, not listed in the Claude app by itself; to open it there: `claude --desktop --resume claude-sess-1`/);

  const f = await tasks.waitFor((await tasks.followUp({ from: 'codex', taskId: t.id, prompt: 'And the tests?' })).id, 20);
  assert.match(f.result, /FAKE CLAUDE resume=claude-sess-1/);
  assert.match(f.result, /shiftnote=1\b/);
  assert.match(tasks.describe(f), /Round: 2 of 5/);
});

test('Claude edits in an isolated worktree in auto mode, and the check runs there', async () => {
  const t = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, isolate: true, prompt: "Add a test WRITE:new.test.mjs=import test from 'node:test'\ntest('new', () => {});", check: 'node --test new.test.mjs' })).id, 20);
  assert.equal(t.status, 'done', t.error);
  assert.match(t.result, /mode=auto/);
  assert.match(t.result, /shiftnote=unset\b/);
  assert.match(t.result, /`node --test new\.test\.mjs` PASSED/);
  assert.ok(!fs.existsSync(path.join(WORK, 'new.test.mjs')));
  tasks.discardTask(t.id);
});

test('the Claude model choice: aliases, thinking level, and a fallback model', async () => {
  const models = await import('../src/models.js');
  const c = models.setChoice('claude', { model: 'Sonnet', effort: 'high', fallback: 'haiku', me: 'codex' });
  assert.deepEqual([c.model, c.effort, c.via, c.fallback], ['sonnet', 'high', 'claude-code', 'haiku']);
  assert.match(models.describeChoice('claude'), /sonnet, thinking high \(in Claude Code, on the Claude plan\); fallback: haiku/);
  assert.match(models.formatOptions('claude', { me: 'codex' }), /In Claude Code — uses the user's Claude plan:[\s\S]*In Antigravity — uses Antigravity's quota[\s\S]*claude-sonnet-5-5-medium/);
  const t = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, prompt: 'x' })).id, 20);
  assert.match(t.result, /model=sonnet effort=high/);
  assert.match(t.result, /fallback=haiku/);
  assert.throws(() => models.setChoice('claude', { model: 'gpt-5', me: 'codex' }), /not known/);
  models.setChoice('claude', { model: 'default', fallback: 'none', me: 'codex' });
});

test('Claude\'s plan limits: stopped mid-task at the threshold, and before starting when a limit is reached', async () => {
  const s = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, prompt: 'Big job CLIMB' })).id, 20);
  assert.equal(s.status, 'failed');
  assert.match(s.error, /Stopped by duet: while this task ran, Claude's 5-hour limit reached 92%[\s\S]*resume_after_reset/);
  assert.match(s.result, /Looked at the folder\./, 'what it did so far is kept');
  // A report already on its way when the task is stopped (95%) may still be read: both are true.
  assert.match(tasks.describe(s), /Claude limits used by this task: 5-hour limit 20% → (92% \(\+72\)|95% \(\+75\))/);
  await assert.rejects(tasks.delegate({ from: 'codex', to: 'claude', cwd: WORK, prompt: 'more' }), /Claude reports its 5-hour limit is (92|95)% used/);
  hub.setPref('quota.claude', null);

  const l = await tasks.waitFor((await tasks.delegate({ from: 'user', to: 'claude', cwd: WORK, prompt: 'LIMITHIT' })).id, 20);
  assert.equal(l.status, 'failed');
  assert.match(l.error, /Claude's usage limit is reached; it resets at (\d{4}-\d\d-\d\d )?\d\d:\d\d/);
  await assert.rejects(tasks.delegate({ from: 'antigravity', to: 'claude', cwd: WORK, prompt: 'x' }), /Claude's usage limit is reached/);
  const w = await tasks.delegate({ from: 'antigravity', to: 'claude', cwd: WORK, prompt: 'later', resume_after_reset: true, user_approval: '恢复后继续' });
  assert.ok(w.options.start_at > Date.now() + 3600 * 1000);
  tasks.cancel(w.id);
  hub.setPref('quota.claude', null);
});

test('claude-runtime reports native mode and status --no-probe skips CLI execution', () => {
  const rt = run('claude-runtime');
  assert.equal(rt.code, 0, rt.out);
  assert.match(rt.out, /Claude Code runtime: native/);
  const np = run('status', '--no-probe');
  assert.equal(np.code, 0, np.out);
  assert.match(np.out, /Runtime selected: native Claude Code/);
  assert.match(np.out, /not probed \(--no-probe/);
});

test('uninstall takes duet out of Claude Code too', () => {
  const { code } = run('uninstall');
  assert.equal(code, 0);
  assert.equal(JSON.parse(fs.readFileSync(path.join(HOME, '.claude.json'), 'utf8')).mcpServers.duet, undefined);
});
