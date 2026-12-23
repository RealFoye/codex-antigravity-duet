// The duet MCP server. The same server runs in every app; `--as codex`, `--as antigravity` or
// `--as claude` says who is calling. It offers tools only for the agents set up on this machine.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import crypto from 'node:crypto';
import { z } from 'zod';
import { hub, AGENTS, TERMINAL } from './hub.js';
import { ask, followUp, waitFor, cancel, refresh, describe, applyTask, discardTask, maxRounds, awaitCommand, MAX_WAIT_SECONDS } from './tasks.js';
import { PRETTY as pretty, SESSION_WORD, peersOf, installedAgents } from './agents.js';
import { resolveClaudePolicy, antigravityClaudeAllowed } from './claude-policy.js';
import { quotaStopPct } from './usage.js';
import { findApp, appModels } from './ag-app.js';
import { statusReport } from './status.js';
import { getChoice, setChoice, formatOptions, describeChoice, claudeRoutes } from './models.js';

export const VERSION = '0.9.0';
export const askTool = (peer) => `ask_${peer}`;
export const modelsTool = (peer) => `${peer}_models`;
export const setModelTool = (peer) => `set_${peer}_model`;

function instructions(me, peers) {
  const policy = resolveClaudePolicy();
  const agClaudeOk = antigravityClaudeAllowed();
  const names = peers.map((p) => pretty[p]);
  const list = names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0];
  const claudeLine = peers.includes('claude')
    ? (policy.effectiveRuntime === 'cage'
      ? '- Claude runs exclusively in the isolated Claude Cage Linux environment for authorized shared projects. Do not run host `claude` or substitute Antigravity Claude models. If Cage is unavailable or the project is not shared in Cage, report the reason to the user.'
      : me === 'codex' && agClaudeOk
        ? '- Claude can run in Claude Code (on the user\'s Claude plan) or, as an independent provider from Codex, as a Claude model inside Antigravity (on Antigravity\'s quota); the first ask_claude shows both and lets the user choose; set_claude_model changes it.'
        : '')
    : '';
  const lines = [
    `duet connects you (${pretty[me]}) with ${list}: ${peers.length > 1 ? 'other coding agents' : 'another coding agent'} on this machine.`,
    ...peers.map((p) => `- ${askTool(p)}: whenever the user mentions ${pretty[p]} ("let ${pretty[p]} ...", "ask ${pretty[p]}", "让 ${pretty[p]}…", "交给 ${pretty[p]}"), hand it the task with this tool. It works in the background in the folder you give, read-only unless you pass allow_edits. Returns a task_id at once; then call task_wait for the result. Do not drive ${pretty[p]}'s CLI or app yourself.`),
    claudeLine,
    '- Write the prompt as a brief (the other agent cannot see your conversation): the user\'s request in their own words; the goal; what not to touch; how it will be checked (acceptance criteria); and facts you have confirmed (no guesses). One main goal per task.',
    '- check: when there is a command that shows whether the work is right (npm test, pytest, cargo test, go test …), pass it as check. duet runs it after the work is done, in Codex\'s sandbox, and adds PASSED/FAILED and the output to the result, so you review with evidence, not just the other agent\'s word.',
    '- task_followup: continue the same session (the other agent keeps its context), e.g. to discuss or challenge its answer over several rounds.',
    '- cwd: always the folder of the project this conversation is about. The other agent works there, in its app\'s project for that folder (added if missing).',
    '- One conversation per project: a later ask_ task to the same agent with the same cwd goes on in the conversation it already has there, also when you did other work in between. It starts a new one only if there is none, it is busy, or its last task failed. Pass new_conversation: true when the user wants a fresh one or an independent opinion.',
    `- Models: the first time, ${askTool(peers[0])}${peers.length > 1 ? ' (or any ask_ tool)' : ''} does not start; it lists that agent's models and thinking levels${peers.includes('antigravity') || (peers.includes('claude') && me === 'codex' && agClaudeOk) ? ', with how much quota each Antigravity model has left' : ''}. Show them to the user, let the user choose, save the choice with the set_<agent>_model tool, then ask again. When the user later wants another model or thinking level ("换成…", "思考等级调高"), call set_<agent>_model; <agent>_models shows the options.`,
    '- Review loops ("let it write, you review"): call the ask_ tool with isolate: true. The other agent works in a separate git worktree and the result includes the diff. Review it; if it is not good, task_followup with what to change (same worktree, same session); when it is good, task_apply brings it into the project; task_discard drops it.',
    `- Round limit: one conversation (a task and its follow-ups) may have ${maxRounds()} rounds. Then duet refuses further task_followup: stop, tell the user where things stand and why it has not converged, and ask whether to keep going. Only if the user says so, call task_followup with user_approval set to their words. Never start a new task to get around the limit.`,
    peers.includes('codex') ? `- Codex limits: results show the tokens each task used and how much of Codex's limits it took. When a limit is ${quotaStopPct()}% used, duet stops handing work to Codex (also mid-task); tell the user and go on only with their words as user_approval, or resume_after_reset.` : '',
    peers.includes('antigravity') || (peers.includes('claude') && me === 'codex' && agClaudeOk) ? '- Antigravity quota is per model: when the chosen one has none left, duet uses the user\'s fallback model or stops and lists the models that still have quota; tell the user and ask.' : '',
    '- Results show the tokens each task used. A task stops by itself after 60 minutes, after 20 quiet minutes, or when it runs the same command over and over (timeout_minutes changes the first).',
    '- Waiting costs tokens: every task_wait call is a model turn. After handing a task over, run the await command the result gives you in the background (your terminal tool\'s background mode) and you are told when it ends, with no model calls in between. Without background commands, use task_wait with a long wait_seconds.',
    '- task_wait / task_list / task_cancel: follow tasks you handed over.',
    '- send_message / read_inbox: short notes between the agents, no task attached.',
    'If your prompt starts with "[duet task <id>]", the task was handed to you: just do it; your final answer goes back automatically.',
  ];
  return lines.filter(Boolean).join('\n');
}

const text = (s) => ({ content: [{ type: 'text', text: s }] });

/** Ask the Antigravity app for fresh per-model quota before listing its models (best effort). */
async function refreshAgQuota(peer) {
  if (peer !== 'antigravity' && !(peer === 'claude' && antigravityClaudeAllowed())) return;
  const app = findApp();
  if (app) { try { await appModels(app); } catch { /* the list shows without quota */ } }
}
const fail = (s) => ({ content: [{ type: 'text', text: s }], isError: true });

/** Turn thrown errors into tool errors instead of protocol errors. */
const safe = (fn) => async (args, extra) => {
  try { return await fn(args, extra); } catch (e) { return fail(e.message); }
};

/** Wait with MCP progress notifications, so clients that support it keep the call alive. */
async function waitWithProgress(taskId, seconds, extra) {
  const token = extra?._meta?.progressToken;
  let n = 0;
  const timer = token !== undefined
    ? setInterval(() => {
      n += 1;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: n, message: `waiting for ${taskId}` } }).catch(() => {});
    }, 10000)
    : null;
  try { return await waitFor(taskId, seconds); } finally { if (timer) clearInterval(timer); }
}

function afterWait(task, waited) {
  const body = describe(task);
  if (TERMINAL.has(task.status)) return text(body);
  return text([
    body,
    '',
    `Still ${task.status}${waited ? ` after ${waited}s` : ''}. To wait without spending tokens, run this command in the background (your terminal tool's background mode, so you are told when it ends); its output is the result:`,
    awaitCommand(task),
    `If you cannot run commands in the background, call task_wait with task_id="${task.id}" and a long wait_seconds (up to ${MAX_WAIT_SECONDS}); each call is a model turn, so do not call it over and over with short waits.`,
  ].join('\n'));
}

const checkArg = (peer) => z.string().optional()
  .describe(`A command that shows whether the work is right, e.g. "npm test" or "pytest -q". duet runs it after ${pretty[peer]} finishes, in Codex's sandbox (no network, writes only in the folder), and adds PASSED/FAILED and its output to the result. Test, build and lint commands only.`);
const allowedArg = z.array(z.string()).optional()
  .describe('Files and folders the task may change, relative to cwd (e.g. ["src/editor", "test/editor.test.ts", "docs/*.md"]). The other agent is told; changes outside them are listed in the result. Follow-ups keep them.');
const timeoutArg = z.number().positive().max(24 * 60).optional()
  .describe('Stop the task after this many minutes (default 60). It also stops after 20 minutes without any activity, or when it runs the same command over and over.');
const resumeArg = z.boolean().optional()
  .describe('Only after duet stopped because a usage limit or quota was reached, and the user agreed (pass their words as user_approval): wait in the background until it resets, then start automatically.');
const approvalArg = z.string().optional()
  .describe('Only after duet stopped (round limit, a usage limit or quota), you told the user, and the user said to go on: the user\'s own words. Never fill this in without asking the user.');

const allowEdits = (peer) => z.boolean().optional()
  .describe(`Let ${pretty[peer]} change files in cwd. Default false (read-only). Only set true when the user asked for changes.`);

export function buildServer(me, peers = peersOf(me)) {
  if (!AGENTS.includes(me)) throw new Error(`--as must be one of: ${AGENTS.join(', ')}`);
  const server = new McpServer({ name: 'duet', version: VERSION }, { instructions: instructions(me, peers.length ? peers : ['codex']) });
  const readOnly = { readOnlyHint: true, openWorldHint: false };
  for (const peer of peers) registerPeerTools(server, me, peer, readOnly);

  server.registerTool('task_wait', {
    title: 'Wait for a task',
    description: 'Get a task\'s status and result, waiting up to wait_seconds for it to finish. Call again if it is still running.',
    inputSchema: {
      task_id: z.string(),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe(`Default ${me === 'codex' ? 600 : me === 'claude' ? 300 : 50}. Prefer the background await command: it costs no tokens while waiting.`),
    },
    annotations: readOnly,
  }, safe(async (a, extra) => {
    // Antigravity gives up on long tool calls, so it waits briefly; the others can wait long.
    const secs = a.wait_seconds ?? (me === 'codex' ? 600 : me === 'claude' ? 300 : 50);
    return afterWait(await waitWithProgress(a.task_id, secs, extra), secs);
  }));

  server.registerTool('task_followup', {
    title: 'Continue a finished task',
    description: `Send more instructions in the same session (${peers.map((p) => SESSION_WORD[p]).join(' / ')}) as a finished task, so the agent keeps its context. Use it to discuss, challenge or refine its answer. Returns a new task_id. A conversation may have ${maxRounds()} rounds; after that duet stops it until the user agrees to go on.`,
    inputSchema: {
      task_id: z.string().describe('The earlier task to continue.'),
      prompt: z.string(),
      check: z.string().optional().describe('Acceptance check command for this round; by default the earlier task\'s check runs again. "" drops it.'),
      allowed_paths: allowedArg,
      timeout_minutes: timeoutArg,
      user_approval: approvalArg,
      resume_after_reset: resumeArg,
      allow_edits: z.boolean().optional().describe('Default: same as the earlier task.'),
      model: z.string().optional().describe('One-off model override; normally the user\'s current choice is used.'),
      effort: z.string().optional().describe('One-off thinking level override.'),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional(),
    },
  }, safe(async (a, extra) => {
    const task = await followUp({ from: me, taskId: a.task_id, prompt: a.prompt, allow_edits: a.allow_edits, model: a.model, effort: a.effort, check: a.check, allowed_paths: a.allowed_paths, timeout_minutes: a.timeout_minutes, user_approval: a.user_approval, resume_after_reset: a.resume_after_reset });
    const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
    return afterWait(done, a.wait_seconds);
  }));

  server.registerTool('task_apply', {
    title: 'Accept an isolated task\'s changes',
    description: 'After reviewing the diff of a task run with isolate: true (or any of its follow-ups), apply its changes to the project folder and remove the worktree. Nothing is staged or committed.',
    inputSchema: { task_id: z.string() },
  }, safe(async (a) => text(applyTask(a.task_id))));

  server.registerTool('task_discard', {
    title: 'Drop an isolated task\'s changes',
    description: 'Throw away the worktree of a task run with isolate: true; the project folder was never touched.',
    inputSchema: { task_id: z.string() },
  }, safe(async (a) => text(discardTask(a.task_id))));

  server.registerTool('task_list', {
    title: 'List duet tasks',
    description: 'List tasks. box="outbox" = tasks you handed over; "inbox" = tasks handed to you.',
    inputSchema: {
      box: z.enum(['outbox', 'inbox', 'all']).optional().describe('Default all.'),
      status: z.enum(['open', 'queued', 'running', 'done', 'failed', 'cancelled']).optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
    annotations: readOnly,
  }, safe(async (a) => {
    const box = a.box || 'all';
    const filter = box === 'outbox' ? { from: me } : box === 'inbox' ? { to: me } : {};
    const tasks = hub().listTasks({ ...filter, status: a.status, limit: a.limit || 20 }).map(refresh);
    if (!tasks.length) return text('No tasks.');
    return text(tasks.map((t) => `${t.id}  ${t.from_agent}→${t.to_agent}  ${t.status.padEnd(9)}  ${t.created_at.slice(0, 16)}  ${t.title}`).join('\n'));
  }));

  server.registerTool('task_cancel', {
    title: 'Cancel a task',
    description: 'Stop a running task you handed over.',
    inputSchema: { task_id: z.string() },
  }, safe(async (a) => text(describe(cancel(a.task_id), { full: false }))));

  // Claude reached only as a model inside Antigravity has no inbox of its own.
  const realPeers = peers.filter((p) => p !== 'claude' || installedAgents().includes('claude'));
  server.registerTool('send_message', {
    title: 'Send a note to another agent',
    description: `Leave a short message in another agent's duet inbox (it reads it with read_inbox). For work you want done, use the ask_ tool instead.`,
    inputSchema: {
      body: z.string(),
      to: z.enum(realPeers.length ? realPeers : ['codex']).optional().describe(`Who gets it${realPeers.length > 1 ? '' : ` (default ${realPeers[0]})`}.`),
      thread: z.string().optional().describe('Optional topic or task id to group messages.'),
    },
  }, safe(async (a) => {
    const to = a.to || (realPeers.length === 1 ? realPeers[0] : null);
    if (!to) throw new Error(`Say who gets it: to = ${realPeers.join(' or ')}.`);
    const m = hub().addMessage({ from: me, to, body: a.body, thread: a.thread });
    return text(`Sent message #${m.id} to ${pretty[to]}.`);
  }));

  server.registerTool('read_inbox', {
    title: 'Read your duet inbox',
    description: 'Read messages other agents (or the user via the duet CLI) left for you. Marks them read.',
    inputSchema: {
      include_read: z.boolean().optional(),
      limit: z.number().int().min(1).max(100).optional(),
    },
  }, safe(async (a) => {
    const rows = hub().inbox(me, { unreadOnly: !a.include_read, markRead: true, limit: a.limit || 20 });
    if (!rows.length) return text('No new messages.');
    return text(rows.map((m) => `#${m.id} from ${m.from_agent} at ${m.created_at.slice(0, 16)}${m.thread ? ` [${m.thread}]` : ''}:\n${m.body}`).join('\n\n'));
  }));

  server.registerTool('bridge_status', {
    title: 'duet bridge status',
    description: 'Check that the agents duet connects are usable, and count open tasks and unread messages.',
    inputSchema: {},
    annotations: readOnly,
  }, safe(async () => text(await statusReport({ me }))));

  return server;
}

function registerPeerTools(server, me, peer, readOnly) {
  const policy = resolveClaudePolicy();
  const agClaudeOk = antigravityClaudeAllowed();
  const claudeDesc = policy.effectiveRuntime === 'cage'
    ? ' Claude runs in the isolated Claude Cage Linux environment for authorized shared projects (see claude_models).'
    : agClaudeOk
      ? ' Claude runs in Claude Code or, as an independent provider, as a Claude model inside Antigravity (see claude_models).'
      : ' Claude runs in Claude Code (see claude_models).';

  server.registerTool(askTool(peer), {
    title: `Ask ${pretty[peer]} to do something`,
    description: `Use whenever the user wants ${pretty[peer]} involved (让 ${pretty[peer]}…, 交给 ${pretty[peer]}, 问问 ${pretty[peer]}): reviews, second opinions, parallel work. Starts the task in ${pretty[peer]} in the background and returns a task_id right away. It goes on in the session ${pretty[peer]} already has with you for this project, or starts one. Then call task_wait for the result, and task_followup to keep discussing it.${peer === 'claude' ? claudeDesc : ` The session also shows up in the ${pretty[peer]} app, in the project of cwd, where the user can open it.`}`,
    inputSchema: {
      prompt: z.string().describe(`A brief for ${pretty[peer]}, which cannot see your conversation: the user's request in their own words, the goal, what not to touch, the acceptance criteria, and facts you have confirmed (no guesses).`),
      cwd: z.string().optional().describe(`Absolute path of the user's project folder to work in (not your own scratch folder, unless the files are only there). The session is placed in the ${pretty[peer]} app's project for this folder (created if missing).`),
      allow_edits: allowEdits(peer),
      isolate: z.boolean().optional().describe(`Work in a separate git worktree of cwd (implies allow_edits): the project is not touched until you review the diff and call task_apply. Use for "${pretty[peer]} writes, you review" loops. cwd must be inside a git repository with at least one commit.`),
      check: checkArg(peer),
      allowed_paths: allowedArg,
      timeout_minutes: timeoutArg,
      user_approval: approvalArg,
      resume_after_reset: resumeArg,
      title: z.string().optional().describe('Short title for the task list.'),
      new_conversation: z.boolean().optional().describe(`Start a new session instead of going on in the one ${pretty[peer]} already has with you for this folder. Only when the user asks for a fresh one, or for an independent opinion.`),
      model: z.string().optional().describe(`Only for a one-off override; normally omit it and the user's chosen ${pretty[peer]} model is used (see ${modelsTool(peer)}).`),
      effort: z.string().optional().describe('One-off thinking level override; normally omit it.'),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Wait this long for the result before returning (default 0).'),
    },
  }, safe(async (a, extra) => {
    if (peer === 'claude') {
      const r = claudeRoutes(me);
      if (r.error) throw new Error(r.error);
      if (r.runtime === 'off' || !r.chosen) {
        throw new Error('Claude is disabled or has no valid runtime selected. Choose one with `node bin/duet.js claude-runtime native|cage|off`.');
      }
    }
    const existingChoice = getChoice(peer);
    const usableChoice = peer === 'claude' && resolveClaudePolicy().effectiveRuntime === 'cage' && existingChoice?.via === 'antigravity'
      ? null
      : existingChoice;
    if (!usableChoice) {
      if (!a.model && !a.effort) {
        await refreshAgQuota(peer);
        return text([
          `NOT STARTED. This is the first task for ${pretty[peer]}, so the user picks its model and thinking level first.`,
          `Show the user the options below (in their language), ask which model and thinking level to use (or "default"),`,
          `save it with ${setModelTool(peer)}, then call ${askTool(peer)} again with the same task.`,
          '',
          formatOptions(peer, { me }),
        ].join('\n'));
      }
      setChoice(peer, { model: a.model, effort: a.effort, me }); // the first explicit choice becomes the default
    }
    const route = peer === 'claude' ? claudeRoutes(me).chosen : null;
    if (peer === 'claude' && route === 'antigravity' && !antigravityClaudeAllowed()) {
      throw new Error('Antigravity Claude provider is disabled by your current Claude runtime policy.');
    }
    const to = route === 'antigravity' ? 'antigravity' : peer;
    const model = route === 'antigravity' ? (a.model || getChoice('claude')?.model) : a.model;
    const task = await ask({ new_conversation: a.new_conversation, from: me, to, as: peer === 'claude' && to !== 'claude' ? 'claude' : undefined, prompt: a.prompt, cwd: a.cwd, title: a.title, allow_edits: a.allow_edits, isolate: a.isolate, model, effort: a.effort ?? (route === 'antigravity' ? getChoice('claude')?.effort : undefined), check: a.check, allowed_paths: a.allowed_paths, timeout_minutes: a.timeout_minutes, user_approval: a.user_approval, resume_after_reset: a.resume_after_reset });
    const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
    return afterWait(done, a.wait_seconds);
  }));

  server.registerTool(modelsTool(peer), {
    title: `List ${pretty[peer]}'s models`,
    description: `Show the models and thinking levels ${pretty[peer]} can use, and which one the user chose. Use it when the user asks what is available or wants to switch.`,
    inputSchema: {},
    annotations: readOnly,
  }, safe(async () => { await refreshAgQuota(peer); return text(formatOptions(peer, { me })); }));

  server.registerTool(setModelTool(peer), {
    title: `Choose ${pretty[peer]}'s model`,
    description: `Save the model and thinking level the user chose for ${pretty[peer]}; all later tasks (and follow-ups) use it. Call it when the user picks or switches ("换成 …", "思考等级调高/调低"). model "default" = ${pretty[peer]}'s own default.`,
    inputSchema: {
      model: z.string().describe(`Model id from ${modelsTool(peer)}, or "default".`),
      effort: z.string().optional().describe('Thinking level, e.g. low, medium, high, xhigh, max; omit or "default" for the model\'s default.'),
      fallback: z.string().optional().describe(peer === 'codex'
        ? 'A model to note as the fallback; "none" removes it. Only when the user asked for it.'
        : `A model to switch to automatically when the chosen one's quota is used up${peer === 'antigravity' && agClaudeOk ? ' (e.g. a Claude model when Gemini runs out)' : ' or it is overloaded'}. Only when the user asked for it. "none" removes it.`),
      ...(peer === 'claude' && me === 'codex' && agClaudeOk ? { via: z.enum(['claude-code', 'antigravity']).optional().describe('Where Claude runs: "claude-code" (the user\'s Claude plan) or "antigravity" (an independent Claude model in Antigravity, on its quota). Normally follows from the model chosen.') } : {}),
    },
  }, safe(async (a) => {
    setChoice(peer, { model: a.model, effort: a.effort, fallback: a.fallback, via: a.via, me });
    return text(`Saved. ${pretty[peer]} will now use: ${describeChoice(peer)}.`);
  }));
}

/** Run the tool server directly over stdio (tests and debugging; the apps start the shim, src/mcp-shim.js). */
export async function runMcpServer(me) {
  await buildServer(me).connect(new StdioServerTransport());
}

// ---- used by the worker processes the shim starts --------------------------------------------

async function inMemory(me) {
  const server = buildServer(me);
  const client = new Client({ name: 'duet-worker', version: VERSION });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(a);
  await client.connect(b);
  return { client, close: () => client.close().catch(() => {}) };
}

/** The tools and instructions this side offers, with this code: {version, instructions, tools, hash}. */
export async function describeTools(me) {
  const { client, close } = await inMemory(me);
  try {
    const tools = [];
    let cursor;
    do {
      const r = await client.listTools(cursor ? { cursor } : {});
      tools.push(...r.tools);
      cursor = r.nextCursor;
    } while (cursor);
    return { version: VERSION, instructions: client.getInstructions() || '', tools, hash: toolsHash(tools) };
  } finally { await close(); }
}

export const toolsHash = (tools) => crypto.createHash('sha256').update(JSON.stringify(tools)).digest('hex').slice(0, 16);

/** Run one tool call with this code. Long waits (task_wait) can take up to MAX_WAIT_SECONDS. */
export async function callTool(me, name, args) {
  const { client, close } = await inMemory(me);
  try {
    return await client.callTool({ name, arguments: args || {} }, undefined, { timeout: (MAX_WAIT_SECONDS + 300) * 1000 });
  } finally { await close(); }
}
