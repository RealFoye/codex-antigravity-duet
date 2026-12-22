// End-to-end tests against a throwaway HOME: fake `codex` binary, fake
// Antigravity language server. Nothing here touches the real ~/.codex or ~/.gemini.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parse } from 'smol-toml';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const FAKE_CODEX = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
const FAKE_AGY = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-test-'));
const WORK = path.join(HOME, 'work', 'proj');

const ORIGINAL_TOML = `# my codex config
model = "gpt-test"

[mcp_servers.node_repl]
command = "/Applications/ChatGPT.app/Contents/Resources/cua_node/bin/node_repl"

[mcp_servers.computer-use]
command = "./Codex Computer Use.app/Contents/MacOS/x"
args = ["mcp"]

[mcp_servers.mytool]
command = "npx"
args = ["-y", "mytool-mcp"]  # keep this comment
env = { MYTOOL_TOKEN = "\${MYTOOL_TOKEN}", MODE = "fast" }

[mcp_servers.remote]
url = "https://example.com/mcp"
bearer_token_env_var = "REMOTE_PAT"

[projects."/tmp/x"]
trust_level = "trusted"
`;
const ORIGINAL_AGENTS = '# My Codex rules\nAlways answer in Chinese.\n';

// No Claude Code or Cage here (real ones may be installed on this machine): these tests are about Codex and Antigravity.
const NO_CLAUDE = path.join(HOME, 'no-claude', 'claude');
const NO_CAGE = path.join(HOME, 'no-cage', 'cage');
const env = { ...process.env, HOME, DUET_CODEX_BIN: FAKE_CODEX, DUET_AGY_BIN: FAKE_AGY, DUET_CLAUDE_BIN: NO_CLAUDE, DUET_CAGE_BIN: NO_CAGE };
delete env.CODEX_HOME;
delete env.DUET_DELEGATED;

function write(rel, text) {
  const f = path.join(HOME, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, text);
  return f;
}
const read = (rel) => fs.readFileSync(path.join(HOME, rel), 'utf8');
const exists = (rel) => fs.existsSync(path.join(HOME, rel));
const cli = (...args) => execFileSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8' });

// Modules under test, imported after HOME is set.
let tasks;
let hubMod;

before(async () => {
  write('.codex/config.toml', ORIGINAL_TOML);
  write('.codex/AGENTS.md', ORIGINAL_AGENTS);
  write('.codex/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: A demo skill.\n---\n\nDo demo things.\n');
  write('.codex/skills/demo-skill/scripts/run.sh', 'echo hi\n');
  write('.codex/skills/no-front/SKILL.md', '# No frontmatter\n\nThis skill explains things.\n');
  write('.codex/skills/.system/hidden/SKILL.md', '---\nname: hidden\ndescription: x\n---\n');
  write('.codex/prompts/fix-bug.md', 'Fix the bug described in $ARGUMENTS.\n');
  write('.gemini/config/mcp_config.json', JSON.stringify({ mcpServers: {
    agserver: { command: 'uvx', args: ['ag-server'], env: { A: '1' } },
    mytool: { url: 'https://ag.example.com/mcp', headers: { Authorization: 'Bearer ${AG_TOKEN}', 'X-Team': 'blue' } },
    pluginish: { command: 'bash', args: ['${PLUGIN_ROOT}/x'] },
  } }));
  write('.gemini/config/skills/ag-skill/SKILL.md', '---\nname: ag-skill\ndescription: From Antigravity.\n---\n\nAG skill body.\n');
  write('.gemini/config/skills/demo-skill/SKILL.md', '---\nname: demo-skill\ndescription: AG has one too.\n---\n');
  write('.gemini/config/AGENTS.md', 'Prefer pnpm over npm.\n');
  fs.mkdirSync(path.join(WORK, 'sub'), { recursive: true });

  process.env.HOME = HOME;
  process.env.DUET_CODEX_BIN = FAKE_CODEX;
  process.env.DUET_AGY_BIN = FAKE_AGY;
  process.env.DUET_CLAUDE_BIN = NO_CLAUDE;
  process.env.DUET_CAGE_BIN = NO_CAGE;
  delete process.env.CODEX_HOME;
  delete process.env.DUET_DELEGATED;
  tasks = await import('../src/tasks.js');
  hubMod = await import('../src/hub.js');
});

after(() => {
  hubMod?.closeHub();
  fs.rmSync(HOME, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

const escRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

test('status works before anything is installed', () => {
  const out = cli('status');
  assert.match(out, /codex-cli 0\.0\.0-fake/);
  assert.match(out, /CLI \(agy\): agy 0\.0\.0-fake/);
  const missing = execFileSync(process.execPath, [CLI, 'status'], { env: { ...env, DUET_AGY_BIN: path.join(HOME, 'nope', 'agy') }, encoding: 'utf8' });
  assert.match(missing, /not installed\. Install: curl -fsSL https:\/\/antigravity\.google\/cli\/install\.sh \| bash/);
  const noProbe = cli('status', '--no-probe');
  assert.match(noProbe, /not probed \(--no-probe/);
});

test('install adds the bridge to both sides and keeps the user config intact', () => {
  cli('install');
  const toml = read('.codex/config.toml');
  assert.ok(toml.startsWith(ORIGINAL_TOML.trimEnd()), 'user config is untouched above the block');
  assert.match(toml, /# keep this comment/);
  const cfg = parse(toml);
  assert.deepEqual(cfg.mcp_servers.duet.args.slice(-3), ['mcp', '--as', 'codex']);
  assert.equal(cfg.mcp_servers.duet.tool_timeout_sec, 900);
  assert.equal(cfg.mcp_servers.duet.default_tools_approval_mode, 'approve', 'Codex does not ask before each duet call');
  assert.equal(cfg.model, 'gpt-test');

  const mcp = JSON.parse(read('.gemini/config/plugins/duet/mcp_config.json'));
  assert.deepEqual(mcp.mcpServers.bridge.args.slice(-3), ['mcp', '--as', 'antigravity']);
  assert.equal(mcp.mcpServers.bridge.env.DUET_CODEX_BIN, FAKE_CODEX);
  assert.equal(mcp.mcpServers.bridge.env.DUET_AGY_BIN, FAKE_AGY);
  assert.doesNotMatch(read('.gemini/config/plugins/duet/rules/duet-bridge.md'), /task_report|sandbox/);
  assert.equal(JSON.parse(read('.gemini/config/plugins/duet/plugin.json')).name, 'duet');
  assert.match(read('.gemini/config/plugins/duet/rules/duet-bridge.md'), /trigger: always_on/);
  assert.match(read('.gemini/config/plugins/duet/rules/duet-bridge.md'), /use\s+`ask_codex` with the project folder as `cwd`/);
  const agents = read('.codex/AGENTS.md');
  assert.ok(agents.startsWith(ORIGINAL_AGENTS), 'user rules kept above the block');
  assert.match(agents, /use\s+`ask_antigravity` with the project folder as `cwd`/);

  cli('install');
  assert.equal(read('.codex/config.toml'), toml, 'install is idempotent');
});

test('sync dry run shows the plan and writes nothing', () => {
  const before = read('.codex/config.toml');
  const out = cli('sync');
  assert.match(out, /Codex → Antigravity/);
  assert.match(out, /mytool as codex-mytool/);
  assert.match(out, /remote \[needs REMOTE_PAT\]/);
  assert.match(out, /node_repl \(used internally by the Codex app\)/);
  assert.match(out, /computer-use \(used internally by the Codex app\)/);
  assert.match(out, /demo-skill \(Antigravity already has a skill with this name\)/);
  assert.match(out, /Antigravity → Codex/);
  assert.match(out, /mytool as ag-mytool/);
  assert.match(out, /pluginish \(uses \$\{PLUGIN_ROOT\}/);
  assert.match(out, /Dry run/);
  assert.doesNotMatch(out, /hidden/);
  assert.equal(read('.codex/config.toml'), before);
});

test('sync --apply writes both directions, and a second sync does not echo items back', () => {
  cli('sync', '--apply');

  // Codex → Antigravity
  const mcp = JSON.parse(read('.gemini/config/plugins/duet/mcp_config.json')).mcpServers;
  assert.ok(mcp.bridge, 'bridge kept');
  assert.deepEqual(mcp['codex-mytool'], { command: 'npx', args: ['-y', 'mytool-mcp'], env: { MODE: 'fast' } });
  assert.equal(mcp.remote.headers.Authorization, 'Bearer ${REMOTE_PAT}');
  assert.equal(mcp.remote.variables[0].name, 'REMOTE_PAT');
  assert.ok(!mcp.node_repl && !mcp['computer-use']);
  assert.ok(exists('.gemini/config/plugins/duet/skills/no-front/SKILL.md'));
  assert.match(read('.gemini/config/plugins/duet/skills/no-front/SKILL.md'), /^---\nname: no-front\ndescription: "No frontmatter"/);
  assert.match(read('.gemini/config/plugins/duet/skills/fix-bug/SKILL.md'), /what the user asked for/);
  assert.ok(!exists('.gemini/config/plugins/duet/skills/demo-skill'));
  assert.match(read('.gemini/config/plugins/duet/rules/codex-AGENTS.md'), /Always answer in Chinese/);
  assert.doesNotMatch(read('.gemini/config/plugins/duet/rules/codex-AGENTS.md'), /ask_antigravity/, "Codex's bridge rule is not synced to Antigravity");

  // Antigravity → Codex
  const cfg = JSON.parse(JSON.stringify(parse(read('.codex/config.toml'))));
  assert.deepEqual(cfg.mcp_servers.agserver, { command: 'uvx', args: ['ag-server'], env: { A: '1' } });
  assert.equal(cfg.mcp_servers['ag-mytool'].bearer_token_env_var, 'AG_TOKEN');
  assert.deepEqual(cfg.mcp_servers['ag-mytool'].http_headers, { 'X-Team': 'blue' });
  assert.equal(cfg.mcp_servers.mytool.command, 'npx', 'user server untouched');
  assert.ok(exists('.codex/skills/ag-skill/.duet-synced'));
  const agents = read('.codex/AGENTS.md');
  assert.ok(agents.startsWith(ORIGINAL_AGENTS.trimEnd()));
  assert.match(agents, /Prefer pnpm over npm/);

  // Round two: nothing synced should bounce back.
  const [toAg, toCx] = cli('sync').split('Antigravity → Codex');
  assert.doesNotMatch(toAg.split('\n').slice(1).join('\n'), /ag-skill|agserver|ag-mytool|MCP servers.*\b(duet|bridge)\b/, 'items from Antigravity are not offered back to it');
  assert.doesNotMatch(toCx, /MCP servers.*\bduet\b|codex-mytool|no-front|fix-bug/, 'items from Codex are not offered back to it');
  assert.match(toCx, /ag-skill/, 'Antigravity skills stay selected');
  const toml1 = read('.codex/config.toml');
  cli('sync', '--apply');
  assert.equal(read('.codex/config.toml'), toml1, 'sync is idempotent');
  assert.match(read('.codex/AGENTS.md'), /Always answer in Chinese/);
  assert.equal((read('.codex/AGENTS.md').match(/Prefer pnpm/g) || []).length, 1);
});

test('Codex tasks are read-only by default and run through codex app-server, in the Codex app project of their folder', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Review the README', cwd: WORK });
  assert.equal(t.status, 'running');
  const done = await tasks.waitFor(t.id, 20);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.external_id, 'fake-thread-1');
  assert.equal(done.meta.backend, 'app-server');
  assert.match(done.result, /approval=never/, 'nothing waits for a click');
  assert.match(done.result, /name=\[Antigravity\] Review the README/, 'the thread is named after who asked');
  assert.match(done.result, /project=proj-1/, 'a Codex project was created for the folder');
  assert.match(done.result, /PROMPT<<Review the README>>/, 'the user-visible message is just the task');
  assert.match(tasks.describe(done), /Shown in: the Codex app, project "proj"/);
  assert.match(done.result, /sandbox=read-only/);
  assert.match(done.result, /shiftnote=1\b/);
  assert.match(done.result, /This is a read-only task: do not modify any files\./);
  assert.match(done.result, /model=cli-model/, 'config model "gpt-test" is not in the CLI catalog, so the first listed one is used');
  assert.equal(done.meta.model, 'cli-model');
  assert.match(done.result, /noLoop=true/, 'delegated Codex has duet switched off');
  assert.match(done.result, new RegExp(`cwd=${escRe(fs.realpathSync(WORK))}`));
  assert.match(done.result, /\[duet task t_[0-9a-f]+\] This task was handed to you by Antigravity/);
  const again = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Once more', cwd: path.join(WORK, 'sub') })).id, 20);
  assert.match(again.result, /project=proj-1/, 'a subfolder uses the existing project');
});

test('a Codex CLI without app-server falls back to codex exec', async () => {
  process.env.FAKE_CODEX_NO_APPSERVER = '1';
  try {
    const done = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Old CLI', cwd: WORK })).id, 20);
    assert.equal(done.status, 'done', done.error);
    assert.equal(done.meta.backend, 'exec');
    assert.match(done.result, /shiftnote=1\b/);
    const follow = await tasks.followUp({ from: 'antigravity', taskId: done.id, prompt: 'Now edit', allow_edits: true });
    const edited = await tasks.waitFor(follow.id, 20);
    assert.equal(edited.meta.backend, 'exec');
    assert.match(edited.result, /shiftnote=unset/);
    assert.match(done.meta.app_server_error, /app-server/);
    assert.match(done.result, /This is a read-only task: do not modify any files\./);
    assert.match(tasks.describe(done), /Shown in: not in the Codex app/);
  } finally { delete process.env.FAKE_CODEX_NO_APPSERVER; }
});

test('allow_edits lets Codex write, and follow-ups resume the same thread with the same access', async () => {
  const t = await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Add a README', cwd: WORK, allow_edits: true });
  const done = await tasks.waitFor(t.id, 20);
  assert.match(done.result, /sandbox=workspace-write/);
  assert.match(done.result, /shiftnote=unset\b/);
  assert.doesNotMatch(done.result, /read-only task/);

  const f = await tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'Now add tests' });
  const fd = await tasks.waitFor(f.id, 20);
  assert.equal(fd.status, 'done');
  assert.match(fd.result, /resume=fake-thread-1/);
  assert.match(fd.result, /sandbox=workspace-write/);
  assert.match(fd.result, /shiftnote=unset/);
  const review = await tasks.followUp({ from: 'antigravity', taskId: fd.id, prompt: 'Review only', allow_edits: false });
  const reviewed = await tasks.waitFor(review.id, 20);
  assert.match(reviewed.result, /sandbox=read-only/);
  assert.match(reviewed.result, /shiftnote=1\b/);
  assert.match(fd.result, /model=cli-model/, 'follow-up keeps the model');
  assert.match(fd.result, /PROMPT<<Now add tests>>/, 'follow-ups send just the new message');
  assert.equal(fd.parent_id, t.id);
});

test('a back-and-forth stops at the round limit until the user agrees to go on', async () => {
  process.env.DUET_MAX_ROUNDS = '3';
  try {
    let t = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Write it', cwd: WORK })).id, 20);
    assert.match(tasks.describe(t), /Round: 1 of 3 in this conversation/);
    for (const n of [2, 3]) {
      t = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: `Redo ${n}` })).id, 20);
      assert.equal(t.status, 'done', t.error);
      assert.match(tasks.describe(t), new RegExp(`Round: ${n} of 3`));
    }
    assert.match(tasks.describe(t), /That was the last round allowed \(3\)\. Do not send another task_followup now/);

    await assert.rejects(tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'Redo 4' }),
      /Stopped by duet: this conversation with Codex has had 3 rounds[\s\S]*Do not continue it another way[\s\S]*why it has not converged[\s\S]*user_approval/);
    await assert.rejects(tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'Redo 4', user_approval: '  ' }), /Stopped by duet/);

    const more = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: t.id, prompt: 'Redo 4', user_approval: '继续，再改两轮' })).id, 20);
    assert.equal(more.status, 'done', more.error);
    assert.equal(more.meta.more_rounds.user_said, '继续，再改两轮');
    assert.match(tasks.describe(more), /Round: 4 of 6 in this conversation \(the user allowed more after round 3\)/);
    assert.doesNotMatch(tasks.describe(more), /last round allowed/);
    const next = await tasks.waitFor((await tasks.followUp({ from: 'antigravity', taskId: more.id, prompt: 'Redo 5' })).id, 20);
    assert.match(tasks.describe(next), /Round: 5 of 6/, 'the approval carries over to later rounds');

    // The user following up from the terminal is never stopped.
    let u = await tasks.waitFor((await tasks.delegate({ from: 'antigravity', to: 'codex', prompt: 'Other work', cwd: WORK })).id, 20);
    for (const n of [2, 3, 4]) u = await tasks.waitFor((await tasks.followUp({ from: 'user', taskId: u.id, prompt: `More ${n}` })).id, 20);
    assert.equal(u.status, 'done', u.error);
    assert.match(tasks.describe(u), /Round: 4 of 6/);
  } finally {
    delete process.env.DUET_MAX_ROUNDS;
  }
});

test('the round limit can be changed, and status shows it', () => {
  assert.match(cli('rounds'), /stops after 5 rounds/);
  assert.match(cli('rounds', '8'), /now stops after 8 rounds/);
  assert.match(cli('status'), /Round limit: 8 rounds per conversation/);
  assert.throws(() => execFileSync(process.execPath, [CLI, 'rounds', '0'], { env, encoding: 'utf8', stdio: 'pipe' }), /from 1 to 50/);
  cli('rounds', '5');
});

test('a failing Codex run is reported as failed with its error', async () => {
  const t = await tasks.delegate({ from: 'user', to: 'codex', prompt: 'PLEASE FAIL', cwd: WORK });
  const done = await tasks.waitFor(t.id, 20);
  assert.equal(done.status, 'failed');
  assert.match(done.error, /fake failure/);
  assert.match(done.error, /something went wrong/);
});

test('cancel stops a running task', async () => {
  const t = await tasks.delegate({ from: 'user', to: 'codex', prompt: 'SLOW job', cwd: WORK });
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(tasks.cancel(t.id).status, 'cancelled');
  await new Promise((r) => setTimeout(r, 3500));
  assert.equal(hubMod.hub().getTask(t.id).status, 'cancelled', 'runner does not overwrite a cancel');
});

test('Antigravity tasks run agy headless in plan mode, in the given folder', async () => {
  const t = await tasks.delegate({ from: 'codex', to: 'antigravity', prompt: 'What does this project do?', cwd: WORK });
  const done = await tasks.waitFor(t.id, 20);
  assert.equal(done.status, 'done', done.error);
  assert.equal(done.external_id, 'agy-conv-1');
  assert.match(done.result, /^AGY RESULT conv=agy-conv-1 resumed=false mode=plan model=default effort=default delegated=1/);
  assert.match(done.result, new RegExp(`cwd=${escRe(fs.realpathSync(WORK))}`));
  assert.match(done.result, /\[duet task t_[0-9a-f]+\] This task was handed to you by Codex/);
  assert.match(done.result, /This is a read-only task/);
  assert.doesNotMatch(done.result, /partial/, 'the final response wins over streamed text');

  const f = await tasks.followUp({ from: 'codex', taskId: t.id, prompt: 'Is it worth building?' });
  const fd = await tasks.waitFor(f.id, 20);
  assert.match(fd.result, /conv=agy-conv-1 resumed=true mode=plan/);
  assert.match(fd.result, /shiftnote=1\b/);
  assert.match(fd.result, /PROMPT<<Is it worth building\?>>/);

  const w = await tasks.delegate({ from: 'codex', to: 'antigravity', prompt: 'Fix it', cwd: WORK, allow_edits: true, model: 'agy-model-b' });
  const edited = await tasks.waitFor(w.id, 20);
  assert.match(edited.result, /mode=auto model=agy-model-b/);
  assert.match(edited.result, /shiftnote=unset/);
});

test('Antigravity policy denials are surfaced, and failures carry the error', async () => {
  const d = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', prompt: 'DENY please', cwd: WORK })).id, 20);
  assert.equal(d.status, 'done');
  assert.match(d.result, /Antigravity blocked some actions under its plan \(read-only\) policy/);
  assert.match(d.result, /write_file\(notes\.md\)/);

  const f = await tasks.waitFor((await tasks.delegate({ from: 'codex', to: 'antigravity', prompt: 'PLEASE FAIL', cwd: WORK })).id, 20);
  assert.equal(f.status, 'failed');
  assert.match(f.error, /fake agy failure/);
});

test('handing work to Antigravity without agy installed says how to install it', async () => {
  const saved = process.env.DUET_AGY_BIN;
  process.env.DUET_AGY_BIN = path.join(HOME, 'nope', 'agy');
  try {
    await assert.rejects(tasks.delegate({ from: 'codex', to: 'antigravity', prompt: 'hi', cwd: WORK }), /agy\) is not installed[\s\S]*install\.sh \| bash[\s\S]*sign in/);
  } finally { process.env.DUET_AGY_BIN = saved; }
});

// ---- MCP, both directions ------------------------------------------------------

async function mcpClient(as, extraEnv = {}) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--as', as], env: { ...env, ...extraEnv }, stderr: 'pipe' });
  const client = new Client({ name: `test-${as}`, version: '0' });
  await client.connect(transport);
  return client;
}
const textOf = (r) => r.content.map((c) => c.text).join('\n');

test('MCP: each side gets ask_<other>, read-only by default, plus the mailbox', async () => {
  const ag = await mcpClient('antigravity');
  const cx = await mcpClient('codex');
  try {
    const names = (await ag.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['ask_codex', 'bridge_status', 'codex_models', 'read_inbox', 'send_message', 'set_codex_model', 'task_apply', 'task_cancel', 'task_discard', 'task_followup', 'task_list', 'task_wait']);
    const cxAsk = (await cx.listTools()).tools.find((t) => t.name === 'ask_antigravity');
    assert.ok(cxAsk.inputSchema.properties.allow_edits);
    assert.equal((await ag.listTools()).tools.find((t) => t.name === 'task_wait').annotations.readOnlyHint, true);

    const first = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Review src/', cwd: WORK } });
    assert.match(textOf(first), /^NOT STARTED/, 'the first handoff asks the user to pick a model');
    await ag.callTool({ name: 'set_codex_model', arguments: { model: 'default' } });
    const r = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Review src/', cwd: WORK, wait_seconds: 20 } });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /antigravity → codex — DONE/);
    assert.match(textOf(r), /Access: read-only/);
    assert.match(textOf(r), /sandbox=read-only/);
    const r2 = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Explain', cwd: WORK, model: 'gpt-other', wait_seconds: 20 } });
    assert.match(textOf(r2), /model=gpt-other/, 'an explicit model wins');

    await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'default' } });
    const q = await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'Is this project useful?', cwd: WORK, wait_seconds: 20 } });
    assert.match(textOf(q), /codex → antigravity — DONE/);
    assert.match(textOf(q), /mode=plan/);
    const id = textOf(q).match(/Task (t_[0-9a-f]+)/)[1];
    const fuTool = (await cx.listTools()).tools.find((t) => t.name === 'task_followup');
    assert.ok(fuTool.inputSchema.properties.user_approval, 'task_followup can carry the user\'s OK to go past the round limit');
    assert.match(fuTool.description, /may have 5 rounds/);
    const askTool = (await cx.listTools()).tools.find((t) => t.name === 'ask_antigravity');
    assert.ok(askTool.inputSchema.properties.check && askTool.inputSchema.properties.user_approval, 'ask_* takes a check and the user\'s OK');
    assert.ok(fuTool.inputSchema.properties.check);
    const fu = await cx.callTool({ name: 'task_followup', arguments: { task_id: id, prompt: 'I disagree: why?', wait_seconds: 20 } });
    assert.match(textOf(fu), /resumed=true/);
    assert.match(textOf(fu), new RegExp(`Follows up: ${id}`));

    const s = await cx.callTool({ name: 'send_message', arguments: { body: 'Heads up: I changed the API.' } });
    assert.match(textOf(s), /Sent message #\d+ to Antigravity/);
    assert.match(textOf(await ag.callTool({ name: 'read_inbox', arguments: {} })), /Heads up: I changed the API\./);
    assert.match(textOf(await ag.callTool({ name: 'read_inbox', arguments: {} })), /No new messages/);

    const still = await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'SLOW one', cwd: WORK, wait_seconds: 1 } });
    assert.match(textOf(still), /Still running after 1s\. To wait without spending tokens, run this command in the background[\s\S]*duet\.js" await t_[0-9a-f]+[\s\S]*task_wait/);
    assert.match(textOf(await cx.callTool({ name: 'bridge_status', arguments: {} })), /CLI \(agy\): agy 0\.0\.0-fake/);
    assert.ok((await ag.callTool({ name: 'task_wait', arguments: { task_id: 't_nope', wait_seconds: 0 } })).isError);
  } finally {
    await ag.close();
    await cx.close();
  }
});

test('MCP: a session that was itself handed a task cannot hand work on', async () => {
  const inner = await mcpClient('antigravity', { DUET_DELEGATED: '1' });
  try {
    const r = await inner.callTool({ name: 'ask_codex', arguments: { prompt: 'bounce this back', cwd: WORK } });
    assert.ok(r.isError);
    assert.match(textOf(r), /cannot hand work on/);
  } finally { await inner.close(); }
});

test('a fresh DUET_HOME never deletes a plugin or rules it did not write', () => {
  const fresh = path.join(HOME, 'fresh-duet-home');
  const pluginBefore = read('.gemini/config/plugins/duet/mcp_config.json');
  execFileSync(process.execPath, [CLI, 'install', '--codex-only'], { env: { ...env, DUET_HOME: fresh }, encoding: 'utf8' });
  assert.equal(read('.gemini/config/plugins/duet/mcp_config.json'), pluginBefore, 'plugin left alone');
  execFileSync(process.execPath, [CLI, 'uninstall'], { env: { ...env, DUET_HOME: fresh }, encoding: 'utf8' });
  assert.ok(exists('.gemini/config/plugins/duet/plugin.json'), 'still there after a foreign uninstall');
  fs.rmSync(fresh, { recursive: true, force: true });
  cli('install'); // put the real state's view back
});

test('uninstall restores every file duet touched', () => {
  cli('uninstall');
  assert.equal(read('.codex/config.toml'), ORIGINAL_TOML);
  assert.equal(read('.codex/AGENTS.md'), ORIGINAL_AGENTS);
  assert.ok(!exists('.codex/skills/ag-skill'));
  assert.ok(exists('.codex/skills/demo-skill/SKILL.md'), 'user skills untouched');
  assert.ok(!exists('.gemini/config/plugins/duet'));
  assert.ok(exists('.gemini/config/skills/ag-skill/SKILL.md'));
  assert.ok(fs.readdirSync(path.join(HOME, '.duet', 'backups')).length > 0, 'backups kept');
});
