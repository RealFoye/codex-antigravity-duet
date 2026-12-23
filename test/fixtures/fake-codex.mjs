#!/usr/bin/env node
// Stands in for the Codex CLI in tests: `codex app-server` (JSON-RPC over stdio) and
// `codex exec` (prompt on stdin, JSONL events, the -o last-message file).
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
if (args[0] === '--version') { console.log('codex-cli 0.0.0-fake'); process.exit(0); }
if (args[0] === 'debug' && args[1] === 'models' && process.env.FAKE_CODEX_NO_MODELS === '1') { process.stderr.write('error: could not load models\n'); process.exit(1); }
if (args[0] === 'debug' && args[1] === 'models') {
  const lv = (...e) => e.map((effort) => ({ effort, description: effort }));
  console.log(JSON.stringify({ models: [
    { slug: 'hidden-model', visibility: 'hide' },
    { slug: 'cli-model', display_name: 'CLI Model', description: 'Fast model.', visibility: 'list', supported_reasoning_levels: lv('low', 'medium', 'high'), default_reasoning_level: 'low' },
    { slug: 'gpt-other', display_name: 'GPT Other', description: 'Deep model.', visibility: 'list', supported_reasoning_levels: lv('low', 'medium', 'high', 'xhigh'), default_reasoning_level: 'medium' },
  ] }));
  process.exit(0);
}
if (args[0] === 'sandbox') {
  // `codex sandbox -P :workspace -C DIR -- CMD…`: run CMD in DIR (the real one adds the sandbox).
  if (process.env.FAKE_CODEX_NO_SANDBOX === '1') { process.stderr.write("error: unrecognized subcommand 'sandbox'\n"); process.exit(2); }
  const { spawnCmdSync } = await import('../../src/paths.js');
  const dir = args[args.indexOf('-C') + 1];
  const cmd = args.slice(args.indexOf('--') + 1);
  const r = spawnCmdSync(cmd[0], cmd.slice(1), { cwd: dir, stdio: 'inherit' });
  process.exit(r.status ?? 1);
}
if (args[0] === 'app-server') {
  if (process.env.FAKE_CODEX_NO_APPSERVER === '1') { process.stderr.write("error: unrecognized subcommand 'app-server'\n"); process.exit(2); }
  await appServer();
} else {
  execMode();
}

// ---- `codex app-server`: JSON-RPC over stdio, like the real one --------------------------
async function appServer() {
  const home = process.env.CODEX_HOME || path.join(process.env.HOME, '.codex');
  const projectsFile = path.join(home, 'fake-projects.json');
  const loadProjects = () => { try { return JSON.parse(fs.readFileSync(projectsFile, 'utf8')); } catch { return []; } };
  const send = (o) => process.stdout.write(JSON.stringify(o) + '\n');
  const threads = {};
  let experimental = false;
  const rl = (await import('node:readline')).createInterface({ input: process.stdin });
  rl.on('line', async (line) => {
    let m;
    try { m = JSON.parse(line); } catch { return; }
    if (m.id == null) return; // notifications from the client
    const p = m.params || {};
    const ok = (result) => send({ jsonrpc: '2.0', id: m.id, result });
    const fail = (message) => send({ jsonrpc: '2.0', id: m.id, error: { code: -32600, message } });
    switch (m.method) {
      case 'initialize': experimental = Boolean(p.capabilities?.experimentalApi); return ok({ userAgent: `${p.clientInfo?.name}/fake` });
      case 'project/list': return experimental ? ok({ data: loadProjects(), nextCursor: null }) : fail('experimental');
      case 'project/create': {
        const list = loadProjects();
        const project = { id: `proj-${list.length + 1}`, name: p.name, roots: p.roots, metadata: {}, createdAt: 0, updatedAt: 0 };
        list.push(project);
        fs.mkdirSync(home, { recursive: true });
        fs.writeFileSync(projectsFile, JSON.stringify(list));
        return ok({ project });
      }
      case 'thread/start': {
        const id = 'fake-thread-1';
        threads[id] = { ...p, resumed: false };
        return ok({ thread: { id, cwd: p.cwd } });
      }
      // A resumed thread's token totals include its earlier turns.
      case 'thread/resume': if (process.env.FAKE_CODEX_NO_THREAD === p.threadId) return fail('no rollout found for thread'); threads[p.threadId] = { ...p, resumed: true, tokens: { inputTokens: 5000, cachedInputTokens: 3000, outputTokens: 100 } }; return ok({ thread: { id: p.threadId } });
      case 'thread/name/set': threads[p.threadId].name = p.name; return ok({});
      case 'turn/interrupt': if (threads[p.threadId]) threads[p.threadId].interrupted = true; return ok({});
      case 'turn/start': {
        const t = threads[p.threadId];
        const text = p.input.map((i) => i.text).join('\n');
        const turnId = 'turn-1';
        ok({ turn: { id: turnId, status: 'inProgress', items: [] } });
        const note = (method, params) => send({ jsonrpc: '2.0', method, params: { threadId: p.threadId, ...params } });
        note('turn/started', { turn: { id: turnId } });
        // Like the real one: account limits, and thread token totals after each model call.
        const quota = Number(text.match(/QUOTA(\d+)/)?.[1] ?? 20);
        const limits = (used) => send({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'codex', primary: { usedPercent: used, windowDurationMins: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: { usedPercent: 10, windowDurationMins: 10080, resetsAt: Math.floor(Date.now() / 1000) + 86400 }, planType: 'plus' } } });
        limits(quota);
        // CLIMB: the 5-hour limit rises during the turn; stop if the client interrupts.
        if (text.includes('CLIMB')) {
          note('item/completed', { turnId, item: { type: 'agentMessage', id: 'c0', text: 'Reviewed the first part.', phase: 'commentary' } });
          for (const used of [86, 89, 92, 95]) {
            await new Promise((r) => setTimeout(r, 150));
            if (t.interrupted) { note('turn/completed', { turn: { id: turnId, status: 'interrupted' } }); return; }
            limits(used);
          }
        }
        // LIMITHIT: Codex refuses because the usage limit is reached.
        if (text.includes('LIMITHIT')) {
          const msg = 'You\u2019ve hit your usage limit. Upgrade to Pro or try again at 3:29 PM.';
          note('error', { turnId, willRetry: false, error: { message: msg, codexErrorInfo: 'usageLimitExceeded' } });
          note('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: msg, codexErrorInfo: 'usageLimitExceeded' } } });
          return;
        }
        // An empty report for another limit, like the real one sends: it must not erase what is known.
        send({ jsonrpc: '2.0', method: 'account/rateLimits/updated', params: { rateLimits: { limitId: 'premium', primary: null, secondary: null, planType: 'plus' } } });
        t.tokens ||= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
        for (const call of [{ inputTokens: 1000, cachedInputTokens: 600, outputTokens: 30 }, { inputTokens: 200, cachedInputTokens: 200, outputTokens: 4 }]) {
          for (const k of Object.keys(call)) t.tokens[k] += call[k];
          note('thread/tokenUsage/updated', { turnId, tokenUsage: { total: { ...t.tokens }, last: call } });
        }
        if (text.includes('SLOW')) {
          for (let i = 0; i < 30; i++) { // 3 seconds of silence, unless interrupted
            await new Promise((r) => setTimeout(r, 100));
            if (t.interrupted) { note('turn/completed', { turn: { id: turnId, status: 'interrupted' } }); return; }
          }
        }
        // REPEAT:<command>; runs the same command again and again (an agent going in circles).
        const again = text.match(/REPEAT:([^;]*);/)?.[1];
        if (again) {
          for (let i = 0; i < 20; i++) {
            await new Promise((r) => setTimeout(r, 50));
            if (t.interrupted) { note('turn/completed', { turn: { id: turnId, status: 'interrupted' } }); return; }
            note('item/completed', { turnId, item: { type: 'commandExecution', id: `c${i}`, command: again, status: 'completed', exitCode: 1 } });
          }
        }
        if (text.includes('PLEASE FAIL')) {
          process.stderr.write('something went wrong\n');
          note('error', { turnId, willRetry: false, error: { message: 'fake failure' } });
          note('turn/completed', { turn: { id: turnId, status: 'failed', error: { message: 'fake failure' } } });
          return;
        }
        note('item/completed', { turnId, item: { type: 'agentMessage', id: 'i1', text: 'interim', phase: 'commentary' } });
        if (t.sandbox === 'workspace-write') {
          for (const [, f, body] of text.matchAll(/WRITE:([\w./-]+)=([^;]*);/g)) {
            fs.mkdirSync(path.dirname(path.join(t.cwd, f)), { recursive: true });
            fs.writeFileSync(path.join(t.cwd, f), body + '\n');
          }
        }
        const summary = [
          `FAKE RESULT resume=${t.resumed ? p.threadId : 'no'} model=${t.model || 'default'} effort=${p.effort || 'default'} sandbox=${t.sandbox} noLoop=${t.config?.mcp_servers?.duet?.enabled === false} approval=${t.approvalPolicy} cwd=${fs.realpathSync(t.cwd)} shiftnote=${process.env.SHIFTNOTE_READ_ONLY ?? 'unset'}`,
          `project=${t.projectId || 'none'} name=${t.name || threads['fake-thread-1']?.name || 'none'} delegated=${process.env.DUET_DELEGATED}`,
          `DEV<<${t.developerInstructions || ''}>>`,
          `PROMPT<<${text}>>`,
          ...(text.includes('ASKBACK') ? ['', 'Should I also update the docs?'] : []),
        ].join('\n');
        note('item/completed', { turnId, item: { type: 'agentMessage', id: 'i2', text: summary, phase: 'final_answer' } });
        note('turn/completed', { turn: { id: turnId, status: 'completed' } });
        return;
      }
      default: return fail(`unknown method ${m.method}`);
    }
  });
}

// ---- `codex exec` ----------------------------------------------------------------------
function execMode() {
const model = args.includes('-m') ? args[args.indexOf('-m') + 1] : 'default';
const effort = (args.find((a) => a.startsWith('model_reasoning_effort=')) || '=default').split('=')[1].replace(/"/g, '');

const out = args[args.indexOf('-o') + 1];
const resume = args[1] === 'resume' ? args[2] : null;
const sandbox = args.includes('-s') ? args[args.indexOf('-s') + 1] : (args.find((a) => a.startsWith('sandbox_mode=')) || '').split('=')[1]?.replace(/"/g, '');
const noLoop = args.includes('mcp_servers.duet.enabled=false');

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
    `FAKE RESULT resume=${resume || 'no'} model=${model} effort=${effort} sandbox=${sandbox} noLoop=${noLoop} cwd=${process.cwd()} shiftnote=${process.env.SHIFTNOTE_READ_ONLY ?? 'unset'}`,
    `PROMPT<<${input}>>`,
  ].join('\n');
  fs.writeFileSync(out, summary);
  emit({ type: 'turn.completed', usage: {} });
  process.exit(0);
});
}
