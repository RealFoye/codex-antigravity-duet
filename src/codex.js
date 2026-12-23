// Codex side: run a task in a background runner through `codex app-server`, the
// interface the Codex app itself uses, so the thread shows up in the Codex app under
// the project of the task's folder. Falls back to `codex exec` for a Codex CLI
// without app-server.
import fs from 'node:fs';
import path from 'node:path';
import { codexBin, stopProcessTree } from './paths.js';
import { codexCatalog, codexModels } from './models.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { AppServer, ensureCodexProject } from './codex-appserver.js';
import { jobDir, workDir, delegatedEnv, runJsonl, tail, beginChanges, finishChanges, watchdog, stoppedError, questionNote, workerRules, promptText, startOver } from './runner.js';
import { fromCodex, codexTurnUsage, saveCodexQuota, saveCodexBlocked, limitTracker, quotaStopPct, when } from './usage.js';
import { checkTask } from './check.js';

import { PRETTY as NAMES } from './agents.js';

/** How the task is framed for Codex: who sent it, what it may do, what to return. */
function instructions(task) {
  const from = NAMES[task.from_agent] || task.from_agent;
  return [
    `[duet task ${task.id}] This task was handed to you by ${from} through the duet bridge.`,
    task.options.allow_edits ? '' : 'This is a read-only task: do not modify any files.',
    task.options.check ? `When you finish, duet runs \`${task.options.check}\` to check the work; make sure it passes.` : '',
    `Your final message is returned to ${from} automatically as the task result, so make it a complete,`,
    'self-contained report: what you found or did, which files you changed, and anything left open.',
    'If the task lists acceptance criteria, say for each one whether it is met.',
    ...workerRules(task),
  ].filter(Boolean).join('\n');
}

function frame(task) {
  return [instructions(task), '', promptText(task)].join('\n');
}

/** The thread's name in the Codex app: who asked, and what. */
export const threadName = (task) => `[${task.from_agent === 'user' ? 'duet' : NAMES[task.from_agent] || task.from_agent}] ${task.title}`.slice(0, 120);

/**
 * The model for a run. The Codex app can offer models the CLI may not use with
 * the same login, so if the configured default is not in the CLI's catalog,
 * fall back to the CLI's first listed model instead of failing.
 */
export function pickModel(task) {
  if (task.options?.model) return task.options.model;
  if (process.env.DUET_CODEX_MODEL) return process.env.DUET_CODEX_MODEL;
  const catalog = codexCatalog();
  if (!catalog?.length) return undefined; // can't tell; let codex use its default
  const def = readCodexConfig().data?.model;
  if (!def || !catalog.includes(def)) return catalog[0];
  // A resumed thread may keep the model of its last request, so name the default for a new one.
  return task.meta?.reuses ? def : undefined;
}

/** The thinking level for a run; undefined leaves it to Codex. As with the model, a new request in an old thread names the default. */
function pickEffort(task, model) {
  if (task.options?.effort || !task.meta?.reuses) return task.options?.effort;
  const m = codexModels()?.find((x) => x.slug === model);
  const configured = readCodexConfig().data?.model_reasoning_effort;
  return (configured && (!m?.efforts?.length || m.efforts.includes(configured)) ? configured : m?.defaultEffort) || undefined;
}

/** A delegated Codex run must not hand work back through the bridge. */
function bridgeInstalled() {
  const cfg = readCodexConfig();
  return Boolean(cfg.ok && cfg.data.mcp_servers?.duet);
}

/** Runs inside the detached runner process. */
export async function runCodexTask(taskId) {
  const task = hub().getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const backend = task.options.backend || process.env.DUET_CODEX_BACKEND || 'app-server';
  if (backend === 'exec') return runCodexExec(task);
  try {
    return await runCodexAppServer(task);
  } catch (e) {
    if (!e.duetFallback) throw e;
    hub().updateTask(taskId, { meta: { app_server_error: e.message } });
    return runCodexExec(task);
  }
}

// ---- through codex app-server (the default) -----------------------------------------

async function runCodexAppServer(task) {
  const h = hub();
  const taskId = task.id;
  const dir = jobDir(taskId);
  const opts = task.options;
  const model = pickModel(task);
  const sandbox = opts.allow_edits ? 'workspace-write' : 'read-only';
  const cwd = workDir(task);

  let server;
  try {
    server = await AppServer.start(codexBin(), {
      cwd,
      env: delegatedEnv(task),
      eventsFile: path.join(dir, 'events.jsonl'),
      onSpawn: (pid) => h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, model: model || 'default', bin: codexBin(), backend: 'app-server' } }),
    });
  } catch (e) {
    server?.close();
    // A Codex CLI without app-server (or one that will not start it): use codex exec.
    throw Object.assign(new Error(e.message), { duetFallback: true });
  }

  const tracker = beginChanges(task);
  let finalAnswer = '';
  let lastAgentMessage = '';
  let failure = '';
  let steps = 0;
  let threadId = opts.session_id || null;
  let turnId = null;
  let firstUsage = null;
  let lastUsage = null;
  // Codex's limits as they move during the task. An agent's task is stopped when one reaches
  // the stop threshold, so the rest stays for the user (unless the user already agreed to go past it).
  const limits = limitTracker();
  const guard = task.from_agent !== 'user' && !task.meta.quota_override;
  let stoppedFor = null;
  let limitHitUntil = null;
  const interrupt = () => { if (threadId && turnId) server.request('turn/interrupt', { threadId, turnId }, 5000).catch(() => {}); };
  // Stop a turn that runs too long, goes quiet, or repeats the same command over and over.
  const watch = watchdog(task, () => interrupt());
  let finish;
  const finished = new Promise((r) => { finish = r; });
  server.onNotification((m) => {
    const p = m.params || {};
    if (m.method === '__exit') { finish({ status: 'failed', error: { message: p.reason } }); return; }
    watch.touch();
    if (m.method === 'item/completed' && p.item?.type === 'commandExecution') watch.command(p.item.command);
    if (m.method === 'item/completed' && p.item?.type === 'mcpToolCall') watch.command(`${p.item.tool} ${JSON.stringify(p.item.arguments)}`);
    if (threadId && p.threadId && p.threadId !== threadId) return;
    if (m.method === 'account/rateLimits/updated') {
      try { saveCodexQuota(p.rateLimits); } catch { /* not essential */ }
      for (const w of limits.add(p.rateLimits)) {
        if (guard && !stoppedFor && w.usedPercent >= quotaStopPct()) {
          const id = p.rateLimits.limitId && p.rateLimits.limitId !== 'codex' ? `${p.rateLimits.limitId} ` : '';
          stoppedFor = { name: `${id}${w.windowMins === 300 ? '5-hour' : w.windowMins === 10080 ? 'weekly' : 'usage'}`, usedPercent: w.usedPercent, resetsAt: w.resetsAt };
          interrupt();
        }
      }
      return;
    }
    if (m.method === 'thread/tokenUsage/updated' && p.tokenUsage && (!turnId || !p.turnId || p.turnId === turnId)) {
      firstUsage ||= p.tokenUsage;
      lastUsage = p.tokenUsage;
      return;
    }
    if (m.method === 'item/completed') {
      steps += 1;
      const item = p.item || {};
      if (item.type === 'agentMessage' && item.text) {
        lastAgentMessage = item.text;
        if (item.phase === 'final_answer') finalAnswer = item.text;
      }
      if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } });
    } else if (m.method === 'error' && !p.willRetry) {
      failure = p.error?.message || failure;
      if (p.error?.codexErrorInfo === 'usageLimitExceeded') { try { limitHitUntil = saveCodexBlocked(p.error.message) || -1; } catch { /* not essential */ } }
    } else if (m.method === 'turn/completed' && (!turnId || p.turn?.id === turnId)) {
      finish(p.turn || { status: 'completed' });
    }
  });
  // On cancel, stop the turn cleanly so the thread in the Codex app ends as interrupted.
  const onTerm = async () => {
    if (threadId && turnId) { try { await server.request('turn/interrupt', { threadId, turnId }, 3000); } catch { /* best effort */ } }
    server.close();
    process.exit(0);
  };
  process.once('SIGTERM', onTerm);

  let turn;
  try {
    const config = bridgeInstalled() ? { mcp_servers: { duet: { enabled: false } } } : {};
    const common = { cwd, sandbox, approvalPolicy: 'never', config, developerInstructions: instructions(task), ...(model ? { model } : {}) };
    if (threadId) {
      try {
        await server.request('thread/resume', { ...common, threadId, excludeTurns: true });
        h.updateTask(taskId, { external_id: threadId });
      } catch (e) {
        if (!task.meta.reuses) throw e; // a follow-up only makes sense in its own thread
        task = startOver(task);
        threadId = null;
      }
    }
    if (!threadId) {
      // Put the thread in the Codex app project of the task's folder (the original
      // folder for isolated tasks, whose worktree lives elsewhere).
      const project = task.cwd ? await ensureCodexProject(server, task.cwd) : null;
      const r = await server.request('thread/start', { ...common, ...(project ? { projectId: project.id } : {}) });
      threadId = r.thread.id;
      h.updateTask(taskId, { external_id: threadId, meta: { codex_project: project } });
      try { await server.request('thread/name/set', { threadId, name: threadName(task) }, 15000); } catch { /* cosmetic */ }
    }
    const effort = pickEffort(task, model);
    const r = await server.request('turn/start', {
      threadId,
      input: [{ type: 'text', text: promptText(task) }],
      ...(effort ? { effort } : {}),
    });
    turnId = r.turn?.id || null;
    if (turnId) h.updateTask(taskId, { meta: { turn_id: turnId } });
    if (stoppedFor || watch.stopped) interrupt(); // stopped before the turn id was known
    turn = await finished;
  } catch (e) {
    turn = { status: 'failed', error: { message: e.message } };
  } finally {
    watch.done();
    process.removeListener('SIGTERM', onTerm);
    // Let a failing server's last stderr lines arrive before it is stopped.
    if (turn?.status !== 'completed') await new Promise((r) => setTimeout(r, 150));
    server.close();
  }

  if (h.getTask(taskId).status === 'cancelled') return;
  const result = (finalAnswer || lastAgentMessage).trim();
  const changes = finishChanges(task, tracker);
  const usage = codexTurnUsage(firstUsage, lastUsage);
  const limitUse = limits.used();
  const meta = { steps, usage, ...(limitUse.length ? { limit_used: limitUse } : {}) };
  if (watch.stopped && !stoppedFor) {
    h.updateTask(taskId, { status: 'failed', result: ((result || '') + changes).trim() || null, error: stoppedError('Codex', watch.stopped), meta: { ...meta, stopped: watch.stopped.reason } });
  } else if (stoppedFor) {
    h.updateTask(taskId, {
      status: 'failed',
      result: ((result || '') + changes).trim() || null,
      error: [
        `Stopped by duet: while this task ran, Codex's ${stoppedFor.name} limit reached ${stoppedFor.usedPercent}%${stoppedFor.resetsAt ? ` (it resets ${when(stoppedFor.resetsAt)})` : ''}. duet stops Codex at ${quotaStopPct()}% so the rest stays for the user.`,
        'What Codex did so far is in the result above and in the Codex app. Tell the user, and ask whether to finish it now (task_followup with their words as user_approval) or automatically after the limit resets (task_followup with resume_after_reset: true and their words as user_approval).',
      ].join('\n'),
      meta: { ...meta, stopped_for_limit: stoppedFor },
    });
  } else if (turn.status === 'completed' && !(failure && !result)) {
    const check = await checkTask(task, cwd);
    h.updateTask(taskId, { status: 'done', result: (result || '(Codex finished without a final message.)') + questionNote(result) + changes + check.text, meta: { ...meta, ...(check.meta ? { check: check.meta } : {}) } });
  } else {
    const err = turn.error?.message || failure || `the Codex turn ended as ${turn.status}`;
    h.updateTask(taskId, {
      status: 'failed',
      result: (result || '') + changes || null,
      error: [
        err,
        limitHitUntil && `duet will not hand work to Codex until ${limitHitUntil > 0 ? when(limitHitUntil) : 'the limit resets'}. Tell the user; to continue automatically then, call task_followup with resume_after_reset: true and the user's words as user_approval.`,
        server.stderr.trim() && `stderr:\n${tail(server.stderr)}`,
      ].filter(Boolean).join('\n\n'),
      meta: { ...meta, ...(limitHitUntil > 0 ? { limit_reached_until: limitHitUntil } : {}) },
    });
  }
}

// ---- through codex exec (fallback) --------------------------------------------------

/** Build the codex exec argv for a task. Exported for tests. */
export function buildCodexArgs(task, lastFile, model = task.options?.model) {
  const opts = task.options || {};
  const sandbox = opts.allow_edits ? 'workspace-write' : 'read-only';
  const common = ['--json', '--skip-git-repo-check', '-o', lastFile];
  if (model) common.push('-m', model);
  const effort = pickEffort(task, model);
  if (effort) common.push('-c', `model_reasoning_effort="${effort}"`);
  // Only override when the entry exists; a bare override would be an invalid server entry.
  if (bridgeInstalled()) common.push('-c', 'mcp_servers.duet.enabled=false');
  if (opts.session_id) {
    return ['exec', 'resume', opts.session_id, ...common, '-c', `sandbox_mode="${sandbox}"`, '-'];
  }
  return ['exec', ...common, '-s', sandbox, '-C', workDir(task), '-'];
}

async function runCodexExec(task) {
  const h = hub();
  const taskId = task.id;
  const dir = jobDir(taskId);
  const lastFile = path.join(dir, 'last-message.txt');
  const model = pickModel(task);
  const isFollowUp = Boolean(task.options.session_id);
  const tracker = beginChanges(task);

  let lastAgentMessage = '';
  let failure = '';
  let steps = 0;
  let usage = null;
  let childPid = null;
  const watch = watchdog(task, () => stopProcessTree(childPid, { forceAfterMs: 0 }));
  const { code, stderr, spawnError } = await runJsonl(codexBin(), buildCodexArgs(task, lastFile, model), {
    cwd: workDir(task),
    env: delegatedEnv(task),
    input: isFollowUp && !task.meta.reuses ? task.prompt : frame(task),
    eventsFile: path.join(dir, 'events.jsonl'),
    onSpawn: (pid) => { childPid = pid; h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, model: model || 'default', bin: codexBin(), backend: 'exec' } }); },
    onEvent: (ev) => {
      watch.touch();
      if (ev.type === 'item.completed' && ev.item?.type === 'command_execution') watch.command(ev.item.command);
      if (ev.type === 'thread.started' && ev.thread_id) h.updateTask(taskId, { external_id: ev.thread_id });
      else if (ev.type === 'item.completed') {
        steps += 1;
        if (ev.item?.type === 'agent_message' && ev.item.text) lastAgentMessage = ev.item.text;
        if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } });
      } else if (ev.type === 'turn.completed' && ev.usage) usage = fromCodex(ev.usage);
      else if (ev.type === 'turn.failed') failure = ev.error?.message || 'turn failed';
      else if (ev.type === 'error' && ev.message) failure = ev.message;
    },
  });

  watch.done();
  if (h.getTask(taskId).status === 'cancelled') return;
  let result = '';
  try { result = fs.readFileSync(lastFile, 'utf8').trim(); } catch { /* no final message file */ }
  result = result || lastAgentMessage;
  const changes = finishChanges(task, tracker);
  if (watch.stopped) {
    h.updateTask(taskId, { status: 'failed', result: ((result || '') + changes).trim() || null, error: stoppedError('Codex', watch.stopped), meta: { steps, exit_code: code, usage, stopped: watch.stopped.reason } });
  } else if (code === 0 && !failure) {
    const check = await checkTask(task, workDir(task));
    h.updateTask(taskId, { status: 'done', result: (result || '(Codex finished without a final message.)') + questionNote(result) + changes + check.text, meta: { steps, exit_code: code, usage, ...(check.meta ? { check: check.meta } : {}) } });
  } else {
    const err = spawnError ? `Could not start codex (${codexBin()}): ${spawnError}` : failure;
    h.updateTask(taskId, {
      status: 'failed',
      result: (result || '') + changes || null,
      error: [err, stderr.trim() && `stderr:\n${tail(stderr)}`].filter(Boolean).join('\n\n') || `codex exited with code ${code}`,
      meta: { steps, exit_code: code, usage },
    });
  }
}
