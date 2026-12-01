#!/usr/bin/env node
// Stands in for `codex exec` in tests: reads the prompt from stdin, prints JSONL
// events like the real CLI, and writes the -o last-message file.
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.0.0-fake'); process.exit(0); }
if (args[0] === 'debug' && args[1] === 'models') {
  const lv = (...e) => e.map((effort) => ({ effort, description: effort }));
  console.log(JSON.stringify({ models: [
    { slug: 'hidden-model', visibility: 'hide' },
    { slug: 'cli-model', display_name: 'CLI Model', description: 'Fast model.', visibility: 'list', supported_reasoning_levels: lv('low', 'medium', 'high'), default_reasoning_level: 'low' },
    { slug: 'gpt-other', display_name: 'GPT Other', description: 'Deep model.', visibility: 'list', supported_reasoning_levels: lv('low', 'medium', 'high', 'xhigh'), default_reasoning_level: 'medium' },
  ] }));
  process.exit(0);
}
const model = args.includes('-m') ? args[args.indexOf('-m') + 1] : 'default';
const effort = (args.find((a) => a.startsWith('model_reasoning_effort=')) || '=default').split('=')[1].replace(/"/g, '');

const out = args[args.indexOf('-o') + 1];
const resume = args[1] === 'resume' ? args[2] : null;
const sandbox = args.includes('-s') ? args[args.indexOf('-s') + 1] : (args.find((a) => a.startsWith('sandbox_mode=')) || '').split('=')[1]?.replace(/"/g, '');
const noLoop = args.includes('mcp_servers.cxag.enabled=false');

let input = '';
process.stdin.on('data', (c) => { input += c; });
process.stdin.on('end', async () => {
  const emit = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  emit({ type: 'thread.started', thread_id: resume || 'fake-thread-1' });
  emit({ type: 'turn.started' });
  if (input.includes('SLOW')) await new Promise((r) => setTimeout(r, 3000));
  if (input.includes('PLEASE FAIL')) {
    emit({ type: 'turn.failed', error: { message: 'fake failure' } });
    process.stderr.write('something went wrong\n');
    process.exit(1);
  }
  emit({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'interim' } });
  // "WRITE:path=content;" writes a file, but only when the sandbox allows edits.
  if (sandbox === 'workspace-write') {
    for (const [, f, body] of input.matchAll(/WRITE:([\w./-]+)=([^;]*);/g)) {
      fs.mkdirSync(path.dirname(path.join(process.cwd(), f)), { recursive: true });
      fs.writeFileSync(path.join(process.cwd(), f), body + '\n');
    }
  }
  const summary = [
    `FAKE RESULT resume=${resume || 'no'} model=${model} effort=${effort} sandbox=${sandbox} noLoop=${noLoop} cwd=${process.cwd()}`,
    `PROMPT<<${input}>>`,
  ].join('\n');
  fs.writeFileSync(out, summary);
  emit({ type: 'turn.completed', usage: {} });
  process.exit(0);
});
