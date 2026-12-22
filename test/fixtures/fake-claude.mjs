#!/usr/bin/env node
// Stands in for the Claude Code CLI in tests, with the output a real `claude -p
// --output-format stream-json --verbose` gives (system init, assistant, rate_limit_event, result),
// and `claude mcp add-json / remove` writing ~/.claude.json like the real one.
// Directives in the prompt: WRITE:path=text; (unless in plan mode), CLIMB (the 5-hour limit
// rises during the task), CQUOTA<n> (5-hour limit n% used), LIMITHIT, PLEASE FAIL.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
const claudeJson = path.join(process.env.HOME, '.claude.json');
const readJson = () => { try { return JSON.parse(fs.readFileSync(claudeJson, 'utf8')); } catch { return {}; } };

if (args[0] === '--version') { console.log('0.0.0-fake (Claude Code)'); process.exit(0); }
if (args[0] === 'mcp') {
  const d = readJson();
  d.mcpServers ||= {};
  const rest = args.slice(1).filter((a, i, all) => a !== '-s' && all[i - 1] !== '-s');
  if (rest[0] === 'add-json') { d.mcpServers[rest[1]] = JSON.parse(rest[2]); fs.writeFileSync(claudeJson, JSON.stringify(d, null, 2)); process.exit(0); }
  if (rest[0] === 'remove') { const had = Boolean(d.mcpServers[rest[1]]); delete d.mcpServers[rest[1]]; fs.writeFileSync(claudeJson, JSON.stringify(d, null, 2)); process.exit(had ? 0 : 1); }
  process.exit(2);
}
if (args[0] !== '-p') { console.error('fake claude: unsupported'); process.exit(2); }

const opt = (name) => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : null; };
const prompt = fs.readFileSync(0, 'utf8');
const session = opt('--resume') || 'claude-sess-1';
const emit = (o) => process.stdout.write(JSON.stringify({ ...o, session_id: session }) + '\n');
const limits = (pct) => emit({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', resetsAt: Math.floor(Date.now() / 1000) + 3600, rateLimitType: 'five_hour', unifiedWindows: { five_hour: { utilization: pct / 100, resetsAt: Math.floor(Date.now() / 1000) + 3600, status: 'allowed' }, seven_day: { utilization: 0.1, resetsAt: Math.floor(Date.now() / 1000) + 86400, status: 'allowed' } } } });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

emit({ type: 'system', subtype: 'init', model: opt('--model') || 'claude-default', permissionMode: opt('--permission-mode') });
emit({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [{ type: 'text', text: 'Looked at the folder.' }] } });
limits(Number(prompt.match(/CQUOTA(\d+)/)?.[1] ?? 20));
if (prompt.includes('CLIMB')) {
  for (const pct of [86, 89, 92, 95]) { await sleep(150); limits(pct); }
  await sleep(2000); // a real run would go on; duet stops it at the threshold
}
// TOOLLOOP: calls the same tool with the same input over and over.
if (prompt.includes('TOOLLOOP')) {
  for (let i = 0; i < 20; i++) {
    await sleep(50);
    emit({ type: 'assistant', message: { model: 'claude-sonnet-5-5', content: [{ type: 'tool_use', id: `t${i}`, name: 'Bash', input: { command: 'npm test' } }] } });
  }
  await sleep(2000);
}
if (prompt.includes('LIMITHIT')) {
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: `Claude AI usage limit reached|${Math.floor(Date.now() / 1000) + 7200}` });
  process.exit(1);
}
if (prompt.includes('PLEASE FAIL')) {
  emit({ type: 'result', subtype: 'error_during_execution', is_error: true, result: 'fake claude failure' });
  process.exit(1);
}
if (opt('--permission-mode') !== 'plan') {
  for (const [, f, body] of prompt.matchAll(/WRITE:([\w./-]+)=([^;]*);/g)) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), f), body + '\n');
  }
}
const summary = [
  `FAKE CLAUDE resume=${opt('--resume') || 'no'} model=${opt('--model') || 'default'} effort=${opt('--effort') || 'default'} mode=${opt('--permission-mode')} prompts=${opt('--permission-prompts')} disallowed=${opt('--disallowedTools')} fallback=${opt('--fallback-model') || 'none'} delegated=${process.env.DUET_DELEGATED} cwd=${fs.realpathSync(process.cwd())} shiftnote=${process.env.SHIFTNOTE_READ_ONLY ?? 'unset'}`,
  `name=${opt('--name') || 'none'}`,
  `SYS<<${opt('--append-system-prompt') || ''}>>`,
  `PROMPT<<${prompt}>>`,
].join('\n');
emit({ type: 'result', subtype: 'success', is_error: false, result: summary, total_cost_usd: 0.0123, num_turns: 2,
  usage: { input_tokens: 10, cache_creation_input_tokens: 1000, cache_read_input_tokens: 4000, output_tokens: 50 },
  modelUsage: { 'claude-sonnet-5-5': { inputTokens: 10, outputTokens: 50 } } });
