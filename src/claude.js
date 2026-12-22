// Claude side: run a task with Claude Code headless (`claude -p`), in a background runner.
// Supports both the native host adapter and the isolated Claude Cage adapter, strictly
// governed by the user's persisted Claude runtime policy.
// Read-only tasks run in plan mode; tasks that may edit run in auto mode. Nothing ever
// waits for someone to approve: whatever would ask is denied (--permission-prompts none).
import path from 'node:path';
import { hub } from './hub.js';
import { claudeBin, PRETTY as NAMES } from './agents.js';
import { resolveClaudePolicy, antigravityClaudeAllowed } from './claude-policy.js';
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

/** Kill child process cleanly, escalating to SIGKILL if it ignores SIGTERM. */
function stopChild(pid) {
  if (!pid) return;
  try { process.kill(pid, 'SIGTERM'); } catch { return; }
  setTimeout(() => { try { process.kill(pid, 'SIGKILL'); } catch { /* already gone */ } }, 1500).unref();
}

/**
 * Resolve the launch spec `{ backend, bin, args, cwd, env, quotaScope, cageBinding }`
 * according to the user's persisted Claude runtime policy.
 * Only dynamically loads `src/cage.js` when the user selected Cage.
 */
async function resolveClaudeLaunch(task, fallback) {
  const policy = resolveClaudePolicy();
  if (policy.corrupt) {
    throw new Error(`Claude task refused because duet configuration is corrupted: ${policy.corrupt}`);
  }
  if (policy.effectiveRuntime === 'off') {
    throw new Error('Claude Code is disabled (claudeCode.runtime = off). Enable it with `node bin/duet.js claude-runtime native|cage`.');
  }
  if (policy.ambiguous) {
    throw new Error(policy.ambiguousReason);
  }

  const wantedBackend = task.options?.backend || task.meta?.backend || null;
  const claudeArgs = buildClaudeArgs(task, { fallback });

  if (policy.effectiveRuntime === 'cage') {
    if (wantedBackend && wantedBackend !== 'cage') {
      throw new Error(`Refusing to run a "${wantedBackend}" Claude task while Claude runtime is set to "cage". Start a new task in Cage instead.`);
    }
    // The guest does not inherit the host environment. Set the hook flag
    // for this Claude Code invocation only, including resumed sessions.
    if (!task.options.allow_edits) {
      claudeArgs.push('--settings', JSON.stringify({ env: { SHIFTNOTE_READ_ONLY: '1' } }));
    }
    const cageMod = await import('./cage.js');
    // Re-verify the pinned immutable binding on every launch (initial, follow-up, and queued resume_after_reset).
    const binding = cageMod.preflightCageTask({
      cwd: task.cwd,
      expectedBinding: task.meta?.cage || null,
      policy,
      claudeArgs,
    });
    const launch = cageMod.buildCageClaudeLaunch(claudeArgs, binding);
    return {
      backend: 'cage',
      ...launch,
      quotaScope: binding.quotaScope,
      cageBinding: binding,
      cageMod,
    };
  }

  // Native runtime: never probes or loads Cage.
  if (wantedBackend === 'cage') {
    throw new Error('Refusing to run a Cage task while Claude runtime is set to "native". Switch to Cage or start a new native task.');
  }
  const bin = claudeBin();
  if (!bin) {
    throw new Error('Native Claude Code CLI is unavailable under the current policy.');
  }
  return {
    backend: 'claude-code',
    bin,
    args: claudeArgs,
    cwd: workDir(task),
    env: delegatedEnv(task),
    quotaScope: 'native',
    cageBinding: null,
    cageMod: null,
  };
}

/** Runs inside the detached runner process. */
export async function runClaudeTask(taskId) {
  const h = hub();
  const task = h.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const dir = jobDir(taskId);
  const choice = getChoice('claude');
  const fallback = choice?.via !== 'antigravity' ? choice?.fallback || null : null;

  const launch = await resolveClaudeLaunch(task, fallback);
  const { backend, bin, args, cwd, env, quotaScope, cageBinding, cageMod } = launch;
  const tracker = beginChanges(task);

  if (cageMod && cageBinding) {
    cageMod.registerActiveCageRun(taskId, {
      projectRoot: cageBinding.projectRoot,
      projectId: cageBinding.projectId,
      envKey: cageBinding.envKey,
      pid: process.pid,
      accountId: cageBinding.accountId,
    });
    h.updateTask(taskId, {
      meta: {
        backend: 'cage',
        cage: {
          version: cageBinding.version,
          profile: cageBinding.profile,
          configPath: cageBinding.configPath,
          envKey: cageBinding.envKey,
          projectId: cageBinding.projectId,
          projectName: cageBinding.projectName,
          projectRoot: cageBinding.projectRoot,
          subdir: cageBinding.subdir,
          accountId: cageBinding.accountId,
          accountName: cageBinding.accountName,
          accountSelector: cageBinding.accountSelector,
          accountLabel: cageBinding.accountLabel,
          accountKey: cageBinding.accountKey,
          quotaScope,
        },
      },
    });
  }

  let result = null;
  let lastText = '';
  let steps = 0;
  let childPid = null;
  // Claude's plan limits as they move during the task (rate_limit_event). An agent's task is
  // stopped when one reaches the stop threshold, so the rest stays for the user.
  const limits = limitTracker();
  const guard = task.from_agent !== 'user' && !task.meta.quota_override;
  let stoppedFor = null;
  const watch = watchdog(task, () => stopChild(childPid));
  const onTerm = () => {
    stopChild(childPid);
    if (cageMod) cageMod.unregisterActiveCageRun(taskId);
    // Give the child a brief window to notice SIGTERM before exiting.
    setTimeout(() => process.exit(0), 250).unref();
  };
  process.once('SIGTERM', onTerm);

  let runOut;
  try {
    runOut = await runJsonl(bin, args, {
      cwd,
      env,
      input: task.prompt,
      eventsFile: path.join(dir, 'events.jsonl'),
      onSpawn: (pid) => {
        childPid = pid;
        h.updateTask(taskId, {
          meta: {
            child_pid: pid,
            runner_pid: process.pid,
            backend,
            model: task.options.model || 'default',
            bin,
            quota_scope: quotaScope,
          },
        });
      },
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
          try { windows = saveClaudeQuota(ev.rate_limit_info, Date.now(), quotaScope); } catch { /* not essential */ }
          limits.addWindows('claude', windows);
          const w = windows.find((x) => x.usedPercent >= quotaStopPct());
          if (guard && !stoppedFor && w) {
            stoppedFor = { name: w.windowMins === 300 ? '5-hour' : w.windowMins === 10080 ? 'weekly' : w.key, usedPercent: w.usedPercent, resetsAt: w.resetsAt };
            stopChild(childPid);
          }
        } else if (ev.type === 'result') {
          result = ev;
        }
      },
    });
  } finally {
    watch.done();
    process.removeListener('SIGTERM', onTerm);
    if (cageMod) cageMod.unregisterActiveCageRun(taskId);
  }

  const { code, stderr, spawnError } = runOut;
  if (h.getTask(taskId).status === 'cancelled') return;
  const answer = (typeof result?.result === 'string' ? result.result : lastText).trim();
  const usage = result?.usage ? fromClaude(result.usage) : null;
  const used = Object.keys(result?.modelUsage || {});
  const limitUse = limits.used();
  const meta = {
    steps, usage, quota_scope: quotaScope,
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
    const check = await checkTask(task, cwd);
    h.updateTask(taskId, { status: 'done', result: (answer || '(Claude finished without a final message.)') + questionNote(answer) + changes + check.text, meta: { ...meta, ...(check.meta ? { check: check.meta } : {}) } });
    return;
  }
  const message = [result?.is_error ? answer || result.subtype : '', spawnError ? `Could not start ${backend === 'cage' ? 'cage' : 'claude'} (${bin}): ${spawnError}` : '', stderr.trim()].filter(Boolean).join('\n');
  let limitNote = null;
  if (isLimitMessage(message)) {
    const until = saveClaudeBlocked(message, Date.now(), quotaScope);
    const agAlt = antigravityClaudeAllowed() ? ', use a Claude model in Antigravity instead,' : '';
    limitNote = `Claude's usage limit is reached${until ? `; it resets at ${when(until)}` : ''}. duet will not hand work to ${backend === 'cage' ? 'this Cage Claude binding' : 'Claude Code'} until then. Tell the user and ask: continue by itself after the reset (task_followup with resume_after_reset: true and their words as user_approval)${agAlt} or do it yourself.`;
  }
  let compatNote = null;
  if (/unknown option.*permission|unsupported.*permission-prompts|interactive approval/i.test(message)) {
    compatNote = 'Claude Code rejected a permission restriction flag or required interactive approval; duet stopped without lowering read-only/permission protections.';
  }
  const label = backend === 'cage' ? 'Claude Code (Cage)' : 'Claude Code';
  h.updateTask(taskId, {
    status: 'failed',
    result: (result?.is_error ? '' : answer) + changes || null,
    error: [limitNote, compatNote, result?.is_error ? `${label}: ${answer || result.subtype}` : '', spawnError ? `Could not start ${backend === 'cage' ? 'cage' : 'claude'} (${bin}): ${spawnError}` : '', stderr.trim() && `stderr:\n${tail(stderr)}`]
      .filter(Boolean).join('\n\n') || `${backend === 'cage' ? 'cage' : 'claude'} exited with code ${code}`,
    meta: { ...meta, exit_code: code },
  });
}
