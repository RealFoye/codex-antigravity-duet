// The duet MCP server. The same server runs on both sides; `--as codex` or
// `--as antigravity` tells it who is calling, so "the other agent" is implied.
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { hub, AGENTS, TERMINAL } from './hub.js';
import { delegate, followUp, waitFor, cancel, refresh, describe, otherAgent, applyTask, discardTask, maxRounds, MAX_WAIT_SECONDS } from './tasks.js';
import { quotaStopPct } from './usage.js';
import { findApp, appModels } from './ag-app.js';
import { statusReport } from './status.js';
import { getChoice, setChoice, formatOptions, describeChoice } from './models.js';

const VERSION = '0.6.0';
const pretty = { codex: 'Codex', antigravity: 'Antigravity' };
export const askTool = (peer) => `ask_${peer}`;
export const modelsTool = (peer) => `${peer}_models`;
export const setModelTool = (peer) => `set_${peer}_model`;

function instructions(me) {
  const peer = otherAgent(me);
  return `duet connects you (${pretty[me]}) with ${pretty[peer]}, another coding agent on this machine.
- ${askTool(peer)}: whenever the user mentions ${pretty[peer]} ("let ${pretty[peer]} ...", "ask ${pretty[peer]}", "让 ${pretty[peer]}…", "交给 ${pretty[peer]}"), hand it the task with this tool. It works in the background in the folder you give, read-only unless you pass allow_edits. Returns a task_id at once; then call task_wait for the result. Do not drive ${pretty[peer]}'s CLI or app yourself.
- Write the prompt as a brief (${pretty[peer]} cannot see your conversation): the user's request in their own words; the goal; what not to touch; how it will be checked (acceptance criteria); and facts you have confirmed (no guesses). One main goal per task.
- check: when there is a command that shows whether the work is right (npm test, pytest, cargo test, go test …), pass it as check. duet runs it after ${pretty[peer]} finishes, in Codex's sandbox, and adds PASSED/FAILED and the output to the result, so you review with evidence, not just ${pretty[peer]}'s word.
- task_followup: continue the same ${pretty[peer]} session (it keeps its context), e.g. to discuss or challenge its answer over several rounds.
- Models: the first time, ${askTool(peer)} does not start; it lists ${pretty[peer]}'s models and thinking levels${peer === 'antigravity' ? ' (and how much quota each has left)' : ''}. Show them to the user, let the user choose, save the choice with ${setModelTool(peer)}, then call ${askTool(peer)} again. When the user later wants another model or thinking level ("换成…", "思考等级调高"), call ${setModelTool(peer)}; ${modelsTool(peer)} shows the options.
- Review loops ("let ${pretty[peer]} write it, you review"): call ${askTool(peer)} with isolate: true. ${pretty[peer]} works in a separate git worktree and the result includes the diff. Review it; if it is not good, task_followup with what to change (same worktree, same session); when it is good, task_apply brings it into the project; task_discard drops it.
- Round limit: one conversation with ${pretty[peer]} (a task and its follow-ups) may have ${maxRounds()} rounds. Then duet refuses further task_followup: stop, tell the user where things stand and why it has not converged, and ask whether to keep going. Only if the user says so, call task_followup with user_approval set to their words. Never start a new task to get around the limit.${peer === 'codex' ? `
- Codex limits: results show the tokens each task used and how much of Codex's limits is used. When a limit is ${quotaStopPct()}% used, duet stops handing work to Codex; tell the user and go on only with their words as user_approval.` : `
- Results show the tokens each task used.`}
- task_wait / task_list / task_cancel: follow tasks you handed over.
- send_message / read_inbox: short notes between the two agents, no task attached.
If your prompt starts with "[duet task <id>]", the task was handed to you: just do it; your final answer goes back automatically.`;
}

const text = (s) => ({ content: [{ type: 'text', text: s }] });

/** Ask the Antigravity app for fresh per-model quota before listing its models (best effort). */
async function refreshAgQuota(peer) {
  if (peer !== 'antigravity') return;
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
  return text(`${body}\n\nStill ${task.status}${waited ? ` after ${waited}s` : ''}. Call task_wait with task_id="${task.id}" again to keep waiting.`);
}

const checkArg = (peer) => z.string().optional()
  .describe(`A command that shows whether the work is right, e.g. "npm test" or "pytest -q". duet runs it after ${pretty[peer]} finishes, in Codex's sandbox (no network, writes only in the folder), and adds PASSED/FAILED and its output to the result. Test, build and lint commands only.`);
const resumeArg = z.boolean().optional()
  .describe('Only after duet stopped because a usage limit or quota was reached, and the user agreed (pass their words as user_approval): wait in the background until it resets, then start automatically.');
const approvalArg = z.string().optional()
  .describe('Only after duet stopped (round limit, a usage limit or quota), you told the user, and the user said to go on: the user\'s own words. Never fill this in without asking the user.');

const allowEdits = (peer) => z.boolean().optional()
  .describe(`Let ${pretty[peer]} change files in cwd. Default false (read-only). Only set true when the user asked for changes.`);

export function buildServer(me) {
  if (!AGENTS.includes(me)) throw new Error(`--as must be one of: ${AGENTS.join(', ')}`);
  const peer = otherAgent(me);
  const server = new McpServer({ name: 'duet', version: VERSION }, { instructions: instructions(me) });
  const readOnly = { readOnlyHint: true, openWorldHint: false };

  server.registerTool(askTool(peer), {
    title: `Ask ${pretty[peer]} to do something`,
    description: `Use whenever the user wants ${pretty[peer]} involved (让 ${pretty[peer]}…, 交给 ${pretty[peer]}, 问问 ${pretty[peer]}): reviews, second opinions, parallel work. Starts the task in ${pretty[peer]} in the background, in its own session, and returns a task_id right away. Then call task_wait for the result, and task_followup to keep discussing in the same session. The session also shows up in the ${pretty[peer]} app, in the project of cwd, where the user can open it.`,
    inputSchema: {
      prompt: z.string().describe(`A brief for ${pretty[peer]}, which cannot see your conversation: the user's request in their own words, the goal, what not to touch, the acceptance criteria, and facts you have confirmed (no guesses).`),
      cwd: z.string().optional().describe(`Absolute path of the user's project folder to work in (not your own scratch folder, unless the files are only there). The session is placed in the ${pretty[peer]} app's project for this folder (created if missing).`),
      allow_edits: allowEdits(peer),
      isolate: z.boolean().optional().describe(`Work in a separate git worktree of cwd (implies allow_edits): the project is not touched until you review the diff and call task_apply. Use for "${pretty[peer]} writes, you review" loops. cwd must be inside a git repository with at least one commit.`),
      check: checkArg(peer),
      user_approval: approvalArg,
      resume_after_reset: resumeArg,
      title: z.string().optional().describe('Short title for the task list.'),
      model: z.string().optional().describe(`Only for a one-off override; normally omit it and the user's chosen ${pretty[peer]} model is used (see ${modelsTool(peer)}).`),
      effort: z.string().optional().describe(`One-off thinking level override; normally omit it.`),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Wait this long for the result before returning (default 0).'),
    },
  }, safe(async (a, extra) => {
    if (!getChoice(peer)) {
      if (!a.model && !a.effort) {
        await refreshAgQuota(peer);
        return text([
          `NOT STARTED. This is the first task for ${pretty[peer]}, so the user picks its model and thinking level first.`,
          `Show the user the options below (in their language), ask which model and thinking level to use (or "default"),`,
          `save it with ${setModelTool(peer)}, then call ${askTool(peer)} again with the same task.`,
          '',
          formatOptions(peer),
        ].join('\n'));
      }
      setChoice(peer, { model: a.model, effort: a.effort }); // the first explicit choice becomes the default
    }
    const task = await delegate({ from: me, to: peer, prompt: a.prompt, cwd: a.cwd, title: a.title, allow_edits: a.allow_edits, isolate: a.isolate, model: a.model, effort: a.effort, check: a.check, user_approval: a.user_approval, resume_after_reset: a.resume_after_reset });
    const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
    return afterWait(done, a.wait_seconds);
  }));

  server.registerTool('task_wait', {
    title: 'Wait for a task',
    description: 'Get a task\'s status and result, waiting up to wait_seconds for it to finish. Call again if it is still running.',
    inputSchema: {
      task_id: z.string(),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Default 120.'),
    },
    annotations: readOnly,
  }, safe(async (a, extra) => {
    const secs = a.wait_seconds ?? 120;
    return afterWait(await waitWithProgress(a.task_id, secs, extra), secs);
  }));

  server.registerTool('task_followup', {
    title: 'Continue a finished task',
    description: `Send more instructions in the same ${peer === 'codex' ? 'Codex thread' : 'Antigravity conversation'} as a finished task, so ${pretty[peer]} keeps its context. Use it to discuss, challenge or refine its answer. Returns a new task_id. A conversation may have ${maxRounds()} rounds; after that duet stops it until the user agrees to go on.`,
    inputSchema: {
      task_id: z.string().describe('The earlier task to continue.'),
      prompt: z.string(),
      check: z.string().optional().describe('Acceptance check command for this round; by default the earlier task\'s check runs again. "" drops it.'),
      user_approval: approvalArg,
      resume_after_reset: resumeArg,
      allow_edits: z.boolean().optional().describe('Default: same as the earlier task.'),
      model: z.string().optional().describe(`One-off model override; normally the user's current choice is used.`),
      effort: z.string().optional().describe('One-off thinking level override.'),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional(),
    },
  }, safe(async (a, extra) => {
    const task = await followUp({ from: me, taskId: a.task_id, prompt: a.prompt, allow_edits: a.allow_edits, model: a.model, effort: a.effort, check: a.check, user_approval: a.user_approval, resume_after_reset: a.resume_after_reset });
    const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
    return afterWait(done, a.wait_seconds);
  }));

  server.registerTool(modelsTool(peer), {
    title: `List ${pretty[peer]}'s models`,
    description: `Show the models and thinking levels ${pretty[peer]} can use, and which one the user chose. Use it when the user asks what is available or wants to switch.`,
    inputSchema: {},
    annotations: readOnly,
  }, safe(async () => { await refreshAgQuota(peer); return text(formatOptions(peer)); }));

  server.registerTool(setModelTool(peer), {
    title: `Choose ${pretty[peer]}'s model`,
    description: `Save the model and thinking level the user chose for ${pretty[peer]}; all later tasks (and follow-ups) use it. Call it when the user picks or switches ("换成 …", "思考等级调高/调低"). model "default" = ${pretty[peer]}'s own default.`,
    inputSchema: {
      model: z.string().describe(`Model id from ${modelsTool(peer)}, or "default".`),
      effort: z.string().optional().describe('Thinking level, e.g. low, medium, high, xhigh, max; omit or "default" for the model\'s default.'),
      fallback: z.string().optional().describe(peer === 'antigravity'
        ? 'A model to switch to automatically when the chosen model\'s Antigravity quota is used up (e.g. a Claude model when Gemini runs out). Only when the user asked for it. "none" removes it.'
        : 'A model to note as the fallback; "none" removes it. Only when the user asked for it.'),
    },
  }, safe(async (a) => {
    setChoice(peer, { model: a.model, effort: a.effort, fallback: a.fallback });
    return text(`Saved. ${pretty[peer]} will now use: ${describeChoice(peer)}.`);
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
    description: `List tasks. box="outbox" = tasks you gave ${pretty[peer]}; "inbox" = tasks ${pretty[peer]} gave you.`,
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

  server.registerTool('send_message', {
    title: `Send a note to ${pretty[peer]}`,
    description: `Leave a short message in ${pretty[peer]}'s duet inbox (it reads it with read_inbox). For work you want done, use ${askTool(peer)} instead.`,
    inputSchema: {
      body: z.string(),
      thread: z.string().optional().describe('Optional topic or task id to group messages.'),
    },
  }, safe(async (a) => {
    const m = hub().addMessage({ from: me, to: peer, body: a.body, thread: a.thread });
    return text(`Sent message #${m.id} to ${pretty[peer]}.`);
  }));

  server.registerTool('read_inbox', {
    title: 'Read your duet inbox',
    description: `Read messages ${pretty[peer]} (or the user via the duet CLI) left for you. Marks them read.`,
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
    description: 'Check that Codex and Antigravity are usable, and count open tasks and unread messages.',
    inputSchema: {},
    annotations: readOnly,
  }, safe(async () => text(await statusReport({ me }))));

  return server;
}

export async function runMcpServer(me) {
  await buildServer(me).connect(new StdioServerTransport());
}
