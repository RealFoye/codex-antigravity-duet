#!/usr/bin/env node
// Stands in for the Antigravity CLI in tests: `agy -p <prompt> --output-format stream-json ...`
// prints NDJSON events in the same shape as real agy 1.5: {"event":"…", "<event>": {…}}.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('agy 0.0.0-fake'); process.exit(0); }
if (args[0] === 'models') {
  console.log('Fetching available models...\nagy-model-a-low\tModel A (Low)\nagy-model-a-high\tModel A (High)\nagy-model-b\tModel B\nclaude-sonnet-5-5-medium\tClaude Sonnet 5.5 (Medium)');
  process.exit(0);
}

const get = (flag) => { const i = args.indexOf(flag); return i >= 0 ? args[i + 1] : undefined; };
const prompt = get('-p');
const mode = get('--mode');
const model = get('--model') || 'default';
const effort = get('--effort') || 'default';
const resumed = get('--conversation');
const id = resumed || 'agy-conv-1';
const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');

emit({ event: 'init', conversation_id: id, init: { cwd: process.cwd(), permission_mode: mode } });
emit({ event: 'step_update', step_update: { conversation_id: id, step_index: 0, state: 'DONE', step_type: 'user_input' } });
emit({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'partial ' } });
emit({ event: 'step_update', step_update: { conversation_id: id, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\n' } });
if (prompt.includes('SLOW')) await new Promise((r) => setTimeout(r, 3000));
if (prompt.includes('PLEASE FAIL')) {
  emit({ event: 'result', result: { conversation_id: id, status: 'ERROR', error: 'fake agy failure' } });
  process.exit(1);
}
// "WRITE:path=content;" writes a file, but only in auto mode (plan mode is read-only).
if (mode === 'auto') {
  for (const [, f, body] of prompt.matchAll(/WRITE:([\w./-]+)=([^;]*);/g)) {
    fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true });
    fs.writeFileSync(path.join(process.cwd(), f), body + '\n');
  }
}
if (prompt.includes('DENY')) process.stderr.write('Permission denied: write_file(notes.md) is not allowed in plan mode\n');
emit({ event: 'result', result: {
  conversation_id: id,
  status: 'SUCCESS',
  response: [
    `AGY RESULT conv=${id} resumed=${Boolean(resumed)} mode=${mode} model=${model} effort=${effort} delegated=${process.env.DUET_DELEGATED} cwd=${process.cwd()} shiftnote=${process.env.SHIFTNOTE_READ_ONLY ?? 'unset'}`,
    `PROMPT<<${prompt}>>`,
  ].join('\n'),
  usage: { input_tokens: 300, output_tokens: 40, thinking_tokens: 10, cache_read_tokens: 100, total_tokens: 340 },
} });
