// Delegation logic shared by the MCP server and the CLI.
import path from 'node:path';
import { hub, AGENTS, TERMINAL } from './hub.js';
import { startRunner, refreshRunnerTask, cancelRunnerTask, jobDir } from './runner.js';
import { agyInstalled, notInstalledMessage } from './agy.js';
import { getChoice, validate } from './models.js';
import { createWorktree, applyWorktree, removeWorktree } from './git.js';

export const MAX_OPEN_PER_AGENT = 4;
export const MAX_WAIT_SECONDS = 600;

export const otherAgent = (a) => (a === 'codex' ? 'antigravity' : a === 'antigravity' ? 'codex' : null);

function titleFrom(prompt) {
  const first = prompt.trim().split('\n')[0];
  return first.length > 80 ? first.slice(0, 77) + '...' : first;
}

/**
 * Create a task for `to` and start it in the background.
 * opts: { from, to, prompt, cwd, title, allow_edits, isolate, model, session_id, parent_id, worktree }
 * isolate: work in a fresh git worktree of cwd, so nothing reaches the project until task_apply.
 */
export async function delegate(opts) {
  const h = hub();
  const to = opts.to;
  if (process.env.CXAG_DELEGATED === '1') {
    throw new Error('This session was itself handed a task through cxag, so it cannot hand work on (this prevents loops). Do the work yourself and put everything in your final answer.');
  }
  if (!AGENTS.includes(to)) throw new Error(`"to" must be one of: ${AGENTS.join(', ')}`);
  if (opts.from === to) throw new Error(`${to} cannot hand a task to itself.`);
  if (!opts.prompt?.trim()) throw new Error('prompt is empty');
  if (to === 'antigravity' && !agyInstalled()) throw new Error(notInstalledMessage());
  // An explicit model/effort wins; otherwise use what the user chose for this side.
  const choice = getChoice(to);
  const model = opts.model && opts.model !== 'default' ? opts.model : (opts.model === 'default' ? null : choice?.model);
  const effort = opts.effort && opts.effort !== 'default' ? opts.effort : (opts.effort === 'default' ? null : choice?.effort);
  validate(to, { model, effort });
  if (opts.isolate && !opts.cwd && !opts.worktree) throw new Error('isolate needs cwd (a folder inside a git repository).');
  if (h.countOpen(to) >= MAX_OPEN_PER_AGENT) {
    throw new Error(`${to} already has ${MAX_OPEN_PER_AGENT} open cxag tasks. Wait for one to finish (task_list) or cancel one.`);
  }
  const isolated = Boolean(opts.isolate || opts.worktree);
  let task = h.createTask({
    from: opts.from,
    to,
    title: opts.title || titleFrom(opts.prompt),
    prompt: opts.prompt,
    cwd: opts.cwd ? path.resolve(opts.cwd) : null,
    options: {
      allow_edits: Boolean(opts.allow_edits || isolated), // isolated work is safe to edit
      ...(isolated ? { isolate: true } : {}),
      ...(model ? { model } : {}),
      ...(effort ? { effort } : {}),
      ...(opts.session_id ? { session_id: opts.session_id } : {}),
    },
    parentId: opts.parent_id || null,
  });
  if (isolated) {
    try {
      const wt = opts.worktree || createWorktree(task.cwd, path.join(jobDir(task.id), 'worktree'));
      task = h.updateTask(task.id, { meta: { worktree: wt } });
    } catch (e) {
      h.updateTask(task.id, { status: 'failed', error: e.message });
      throw e;
    }
  }
  return startRunner(task, to === 'codex' ? '_run-codex' : '_run-agy');
}

/** Continue the same Codex thread / Antigravity conversation as an earlier task. */
export async function followUp({ from, taskId, prompt, allow_edits, model, effort }) {
  const prev = hub().getTask(taskId);
  if (!prev) throw new Error(`No task ${taskId}`);
  const open = refresh(prev);
  if (!TERMINAL.has(open.status)) throw new Error(`Task ${taskId} is still ${open.status}; wait for it before following up.`);
  if (!open.external_id) throw new Error(`Task ${taskId} has no ${prev.to_agent} session to continue.`);
  const wt = prev.meta.worktree;
  if (wt?.closed) throw new Error(`Task ${taskId}'s worktree was already ${wt.closed}. Start a new task instead.`);
  return delegate({
    from,
    to: prev.to_agent,
    prompt,
    cwd: prev.cwd,
    title: `Follow-up: ${prev.title}`.slice(0, 80),
    allow_edits: allow_edits ?? prev.options.allow_edits,
    // Follow-ups use the user's current choice (so "switch to X" applies mid-discussion) unless told otherwise.
    model,
    effort,
    session_id: open.external_id,
    parent_id: prev.id,
    ...(wt ? { worktree: wt } : {}), // a redo continues in the same worktree
  });
}

function closeWorktree(wt, how) {
  for (const t of hub().tasksWithWorktree(wt.path)) {
    hub().updateTask(t.id, { meta: { worktree: { ...t.meta.worktree, closed: how } } });
  }
}

function openWorktreeOf(taskId) {
  const task = hub().getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const wt = task.meta.worktree;
  if (!wt) throw new Error(`Task ${taskId} did not run in an isolated worktree; its changes are already in ${task.cwd}.`);
  if (wt.closed) throw new Error(`Task ${taskId}'s worktree was already ${wt.closed}.`);
  const busy = hub().tasksWithWorktree(wt.path).map(refresh).find((t) => !TERMINAL.has(t.status));
  if (busy) throw new Error(`Task ${busy.id} is still working in this worktree; wait for it first.`);
  return wt;
}

/** Bring an isolated task's changes into the project and remove its worktree. */
export function applyTask(taskId) {
  const wt = openWorktreeOf(taskId);
  const r = applyWorktree(wt);
  closeWorktree(wt, r.empty ? 'discarded (it had no changes)' : 'applied');
  return r.empty ? `Task ${taskId} made no changes; nothing to apply. The worktree was removed.`
    : `Applied the changes from task ${taskId} to ${wt.root} (working tree only, nothing staged or committed). To undo exactly these changes: git -C "${wt.root}" apply -R "${r.patch}"`;
}

/** Drop an isolated task's changes and remove its worktree. */
export function discardTask(taskId) {
  const wt = openWorktreeOf(taskId);
  removeWorktree(wt);
  closeWorktree(wt, 'discarded');
  return `Discarded the changes from task ${taskId}; ${wt.root} was never touched.`;
}

export function refresh(task) {
  if (!task || TERMINAL.has(task.status)) return task;
  return refreshRunnerTask(task);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Poll until the task is finished or `seconds` pass. */
export async function waitFor(taskId, seconds = 0) {
  const deadline = Date.now() + Math.min(Math.max(0, seconds), MAX_WAIT_SECONDS) * 1000;
  let task = refresh(hub().getTask(taskId));
  if (!task) throw new Error(`No task ${taskId}`);
  while (!TERMINAL.has(task.status) && Date.now() < deadline) {
    await sleep(1500);
    task = refresh(hub().getTask(taskId));
  }
  return task;
}

export function cancel(taskId) {
  const task = hub().getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  if (TERMINAL.has(task.status)) return task;
  return cancelRunnerTask(task);
}

/** Human/agent-readable view of a task. */
export function describe(task, { full = true } = {}) {
  if (!task) return 'No such task.';
  const lines = [
    `Task ${task.id} — ${task.from_agent} → ${task.to_agent} — ${task.status.toUpperCase()}`,
    `Title: ${task.title}`,
    `Access: ${task.options.allow_edits ? 'may edit files' : 'read-only'}`,
  ];
  if (task.cwd) lines.push(`Folder: ${task.cwd}`);
  const wt = task.meta.worktree;
  if (wt) lines.push(`Worktree: ${wt.path} (${wt.closed || 'changes not applied yet: task_apply / task_followup / task_discard'})`);
  if (task.external_id) lines.push(`${task.to_agent === 'codex' ? 'Codex thread' : 'Antigravity conversation'}: ${task.external_id}`);
  if (task.meta.model || task.options.model) lines.push(`Model: ${task.options.model || task.meta.model}${task.options.effort ? `, thinking ${task.options.effort}` : ''}`);
  if (task.parent_id) lines.push(`Follows up: ${task.parent_id}`);
  lines.push(`Created: ${task.created_at}${task.finished_at ? `  Finished: ${task.finished_at}` : ''}`);
  if (!TERMINAL.has(task.status) && task.meta.steps) lines.push(`Progress: ${task.meta.steps} steps so far`);
  if (full && task.result) lines.push('', 'Result:', task.result);
  if (full && task.error) lines.push('', 'Error:', task.error);
  return lines.join('\n');
}
