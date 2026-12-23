// Picking each side's model and thinking level: asked on the first handoff,
// remembered afterwards, switchable at any time, validated against what's available.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-models-'));
const WORK = path.join(HOME, 'proj');
const env = {
  ...process.env, HOME,
  DUET_CODEX_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs'),
  DUET_AGY_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs'),
  DUET_CLAUDE_BIN: path.join(HOME, 'no-claude'),
  DUET_CAGE_BIN: path.join(HOME, 'no-cage'),
};
delete env.CODEX_HOME;
delete env.DUET_DELEGATED;
const cli = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
const textOf = (r) => r.content.map((c) => c.text).join('\n');

let ag;
let cx;
async function client(as) {
  const c = new Client({ name: `t-${as}`, version: '0' });
  await c.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--as', as], env, stderr: 'pipe' }));
  return c;
}

before(async () => {
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "gpt-other"\nmodel_reasoning_effort = "xhigh"\n');
  fs.mkdirSync(WORK, { recursive: true });
  ag = await client('antigravity');
  cx = await client('codex');
});

after(async () => {
  await ag?.close();
  await cx?.close();
  fs.rmSync(HOME, { recursive: true, force: true });
});

test('the first handoff lists models and thinking levels instead of starting', async () => {
  const r = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Review it', cwd: WORK } });
  const t = textOf(r);
  assert.ok(!r.isError);
  assert.match(t, /^NOT STARTED/);
  assert.match(t, /set_codex_model/);
  assert.match(t, /current choice: not chosen yet/);
  assert.match(t, /- cli-model \(CLI Model\): Fast model\.\n\s+thinking levels: low, medium, high \(default low\)/);
  assert.match(t, /- gpt-other \(GPT Other\)/);
  assert.doesNotMatch(t, /hidden-model/);
  assert.match(cli('tasks'), /No tasks yet/, 'nothing was started');
});

test('choosing saves the model and thinking level, and tasks use them', async () => {
  const s = await ag.callTool({ name: 'set_codex_model', arguments: { model: 'cli-model', effort: 'high' } });
  assert.match(textOf(s), /Saved\. Codex will now use: cli-model, thinking high\./);
  const r = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Review it', cwd: WORK, wait_seconds: 20 } });
  assert.match(textOf(r), /Model: cli-model, thinking high/);
  assert.match(textOf(r), /model=cli-model effort=high/);
  assert.match(cli('status'), /Model for tasks: cli-model, thinking high/);
});

test('switching applies to later tasks and to follow-ups in the same session', async () => {
  const first = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'Round 1', cwd: WORK, wait_seconds: 20 } });
  const id = textOf(first).match(/Task (t_[0-9a-f]+)/)[1];
  await ag.callTool({ name: 'set_codex_model', arguments: { model: 'gpt-other', effort: 'xhigh' } });
  const fu = await ag.callTool({ name: 'task_followup', arguments: { task_id: id, prompt: 'Round 2', wait_seconds: 20 } });
  assert.match(textOf(fu), /resume=fake-thread-1 model=gpt-other effort=xhigh/);
  const once = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'One-off', cwd: WORK, model: 'cli-model', effort: 'low', wait_seconds: 20 } });
  assert.match(textOf(once), /model=cli-model effort=low/, 'a one-off override');
  assert.match(textOf(await ag.callTool({ name: 'codex_models', arguments: {} })), /current choice: gpt-other, thinking xhigh/, 'the override did not change the saved choice');
});

test('"default" means the tool\'s own default model and level', async () => {
  await ag.callTool({ name: 'set_codex_model', arguments: { model: 'default' } });
  assert.match(textOf(await ag.callTool({ name: 'codex_models', arguments: {} })), /current choice: default \(gpt-other, thinking xhigh\)/);
  const r = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'x', cwd: WORK, new_conversation: true, wait_seconds: 20 } });
  assert.match(textOf(r), /model=default effort=default/, 'nothing passed: Codex uses its config');
  const again = await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'x', cwd: WORK, wait_seconds: 20 } });
  assert.match(textOf(again), /resume=(?!no)\S+ model=gpt-other effort=xhigh/, 'an old thread may keep its last model, so the config\'s is named');
});

test('unknown models and thinking levels are rejected with the valid options', async () => {
  const bad = await ag.callTool({ name: 'set_codex_model', arguments: { model: 'gpt-9' } });
  assert.ok(bad.isError);
  assert.match(textOf(bad), /"gpt-9" is not available.*Available: cli-model, gpt-other/);
  const badLevel = await ag.callTool({ name: 'set_codex_model', arguments: { model: 'cli-model', effort: 'xhigh' } });
  assert.ok(badLevel.isError);
  assert.match(textOf(badLevel), /"xhigh" is not available for cli-model\. Choose one of: low, medium, high/);
  const agyBad = await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'default', effort: 'ultra' } });
  assert.match(textOf(agyBad), /Choose one of: low, medium, high, xhigh, max/);
});

test('Antigravity: list, choose, and the first explicit model is remembered', async () => {
  const list = textOf(await cx.callTool({ name: 'antigravity_models', arguments: {} }));
  assert.match(list, /- agy-model-a-low \(Model A \(Low\)\)/);
  assert.match(list, /pick the variant/);
  const r = await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'Look', cwd: WORK, model: 'agy-model-b', effort: 'max', wait_seconds: 20 } });
  assert.match(textOf(r), /model=agy-model-b effort=max/, 'giving a model on the first call starts it');
  assert.match(textOf(await cx.callTool({ name: 'antigravity_models', arguments: {} })), /current choice: agy-model-b, thinking max/);
  const next = await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'Again', cwd: WORK, wait_seconds: 20 } });
  assert.match(textOf(next), /model=agy-model-b effort=max/);
});

test('CLI: models and model commands', () => {
  assert.match(cli('models', '--for', 'antigravity'), /agy-model-a-high/);
  assert.match(cli('model', '--for', 'antigravity', 'agy-model-a-high'), /will now use: agy-model-a-high\./);
  assert.match(cli('status'), /Antigravity[\s\S]*Model for tasks: agy-model-a-high/);
});

test('disabling Antigravity Claude models blocks direct selection and fallback while keeping non-Claude models working', async () => {
  cli('claude-runtime', 'off', '--yes');
  try {
    assert.doesNotMatch(cli('models', '--for', 'antigravity'), /claude-sonnet/i);
    const badDirect = await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'claude-sonnet-5-5-medium' } });
    assert.ok(badDirect.isError);
    assert.match(textOf(badDirect), /blocked|disabled/i);
    const badFb = await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'agy-model-a-low', fallback: 'claude-sonnet-5-5-medium' } });
    assert.ok(badFb.isError);
    const ok = await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'agy-model-a-low', fallback: 'agy-model-b' } });
    assert.ok(!ok.isError, textOf(ok));
  } finally {
    fs.rmSync(path.join(HOME, '.duet', 'state.json'), { force: true });
  }
});
