// Claude side: run a task with the Claude Code CLI, headless (`claude -p`), in a background
// runner. Read-only tasks run in plan mode; tasks that may edit run in auto mode. Nothing ever
// waits for someone to approve: whatever would ask is denied (--permission-prompts none).
import path from 'node:path';
import { hub } from './hub.js';
import { claudeBin, PRETTY as NAMES } from './agents.js';
import { jobDir, workDir, delegatedEnv, runJsonl, tail, beginChanges, finishChanges, watchdog, stoppedError, questionNote, workerRules } from './runner.js';
import { checkTask } from './check.js';
import { fromClaude, saveClaudeBlocked, saveClaudeQuota, limitTracker, quotaStopPct, isLimitMessage, when } from './usage.js';
import { getChoice } from './models.js';

/** How the task is framed for Claude: who sent it, what it may do, what to return. */
function instructions(task) {
  const from = NAMES[task.from_agent] || task.from_agent;
  return [
    `[duet task ${task.id}] This task was handed to you by ${from} through the duet bridge.`,
    task.options.allow_edits ? '' : 'This is a read-only task: do not modify any files.',
    task.options.check ? `When you finish, duet runs \`${task.options.check}\` to check the work; make sure it passes.` : '',
    'Do the work yourself: the duet tools are not available in this session.',
    `Your final message is returned to ${from} automatically as the task result, so make it a complete,`,
    'self-contained report: what you found or did, which files you changed, and anything left open.',
    'If the task lists acceptance criteria, say for each one whether it is met.',
    ...workerRules(task),
  ].filter(Boolean).join('\n');
}

export const sessionName = (task) => `[${task.from_agent === 'user' ? 'duet' : NAMES[task.from_agent] || task.from_agent}] ${task.title}`.slice(0, 120);

/** The `claude` argv for a task (the prompt goes on stdin). Exported for tests. */
export function buildClaudeArgs(task, { model = task.options?.model, effort = task.options?.effort, fallback } = {}) {
  const opts = task.options || {};
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--permission-mode', opts.allow_edits ? 'auto' : 'plan',
    '--permission-prompts', 'none',
    // A delegated session must not hand work on (DUET_DELEGATED also makes duet refuse).
    '--disallowedTools', 'mcp__duet',
    '--append-system-prompt', instructions(task),
  ];
  if (opts.session_id) args.push('--resume', opts.session_id);
  else args.push('--name', sessionName(task));
  if (model) args.push('--model', model);
  if (effort) args.push('--effort', effort);
  if (fallback) args.push('--fallback-model', fallback);
  return args;
}

/** Runs inside the detached runner process. */
export async function runClaudeTask(taskId) {
  const h = hub();
  const task = h.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const dir = jobDir(taskId);
  const choice = getChoice('claude');
  const fallback = choice?.via !== 'antigravity' ? choice?.fallback || null : null;
  const tracker = beginChanges(task);

  let result = null;
  let lastText = '';
  let steps = 0;
  let childPid = null;
  // Claude's plan limits as they move during the task (rate_limit_event). An agent's task is
  // stopped when one reaches the stop threshold, so the rest stays for the user.
  const limits = limitTracker();
  const guard = task.from_agent !== 'user' && !task.meta.quota_override;
  let stoppedFor = null;
  const watch = watchdog(task, () => { try { process.kill(childPid, 'SIGTERM'); } catch { /* gone */ } });
  const { code, stderr, spawnError } = await runJsonl(claudeBin(), buildClaudeArgs(task, { fallback }), {
    cwd: workDir(task),
    env: delegatedEnv(),
    input: task.prompt,
    eventsFile: path.join(dir, 'events.jsonl'),
    onSpawn: (pid) => { childPid = pid; h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, backend: 'claude-code', model: task.options.model || 'default', bin: claudeBin() } }); },
    onEvent: (ev) => {
      watch.touch();
      if (ev.session_id && !h.getTask(taskId).external_id) h.updateTask(taskId, { external_id: ev.session_id });
      if (ev.type === 'assistant') {
        steps += 1;
        for (const c of ev.message?.content || []) if (c.type === 'tool_use') watch.command(`${c.name} ${JSON.stringify(c.input)}`);
        const texts = (ev.message?.content || []).filter((c) => c.type === 'text' && c.text).map((c) => c.text);
        if (texts.length) lastText = texts.join('\n');
        if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } });
      } else if (ev.type === 'rate_limit_event') {
        let windows = [];
        try { windows = saveClaudeQuota(ev.rate_limit_info); } catch { /* not essential */ }
        limits.addWindows('claude', windows);
        const w = windows.find((x) => x.usedPercent >= quotaStopPct());
        if (guard && !stoppedFor && w) {
          stoppedFor = { name: w.windowMins === 300 ? '5-hour' : w.windowMins === 10080 ? 'weekly' : w.key, usedPercent: w.usedPercent, resetsAt: w.resetsAt };
          try { process.kill(childPid, 'SIGTERM'); } catch { /* already gone */ }
        }
      } else if (ev.type === 'result') {
        result = ev;
      }
    },
  });

  watch.done();
  if (h.getTask(taskId).status === 'cancelled') return;
  const answer = (typeof result?.result === 'string' ? result.result : lastText).trim();
  const usage = result?.usage ? fromClaude(result.usage) : null;
  const used = Object.keys(result?.modelUsage || {});
  const limitUse = limits.used();
  const meta = {
    steps, usage,
    ...(typeof result?.total_cost_usd === 'number' ? { cost_usd: result.total_cost_usd } : {}),
    ...(result?.num_turns ? { turns: result.num_turns } : {}),
    ...(used.length ? { model_used: used.join(', ') } : {}),
    ...(limitUse.length ? { limit_used: limitUse } : {}),
  };
  const changes = finishChanges(task, tracker);
  if (watch.stopped && !stoppedFor) {
    h.updateTask(taskId, { status: 'failed', result: ((lastText || '') + changes).trim() || null, error: stoppedError('Claude', watch.stopped), meta: { ...meta, stopped: watch.stopped.reason } });
    return;
  }
  if (stoppedFor) {
    h.updateTask(taskId, {
      status: 'failed',
      result: ((lastText || '') + changes).trim() || null,
      error: [
        `Stopped by duet: while this task ran, Claude's ${stoppedFor.name} limit reached ${stoppedFor.usedPercent}%${stoppedFor.resetsAt ? ` (it resets ${when(stoppedFor.resetsAt)})` : ''}. duet stops Claude at ${quotaStopPct()}% so the rest stays for the user.`,
        'What Claude did so far is above and in its session. Tell the user, and ask whether to finish it now (task_followup with their words as user_approval) or automatically after the reset (task_followup with resume_after_reset: true and their words as user_approval).',
      ].join('\n'),
      meta: { ...meta, stopped_for_limit: stoppedFor },
    });
    return;
  }
  const ok = code === 0 && !spawnError && result && !result.is_error;
  if (ok) {
    const check = await checkTask(task, workDir(task));
    h.updateTask(taskId, { status: 'done', result: (answer || '(Claude finished without a final message.)') + questionNote(answer) + changes + check.text, meta: { ...meta, ...(check.meta ? { check: check.meta } : {}) } });
    return;
  }
  const message = [result?.is_error ? answer || result.subtype : '', spawnError ? `Could not start claude (${claudeBin()}): ${spawnError}` : '', stderr.trim()].filter(Boolean).join('\n');
  let limitNote = null;
  if (isLimitMessage(message)) {
    const until = saveClaudeBlocked(message);
    limitNote = `Claude's usage limit is reached${until ? `; it resets at ${when(until)}` : ''}. duet will not hand work to Claude Code until then. Tell the user and ask: continue by itself after the reset (task_followup with resume_after_reset: true and their words as user_approval), use a Claude model in Antigravity instead, or do it yourself.`;
  }
  h.updateTask(taskId, {
    status: 'failed',
    result: (result?.is_error ? '' : answer) + changes || null,
    error: [limitNote, result?.is_error ? `Claude Code: ${answer || result.subtype}` : '', spawnError ? `Could not start claude (${claudeBin()}): ${spawnError}` : '', stderr.trim() && `stderr:\n${tail(stderr)}`]
      .filter(Boolean).join('\n\n') || `claude exited with code ${code}`,
    meta: { ...meta, exit_code: code },
  });
}
