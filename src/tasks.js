// Delegation logic shared by the MCP server and the CLI.
import path from 'node:path';
import { hub, AGENTS, TERMINAL } from './hub.js';
import fs from 'node:fs';
import { startRunner, refreshRunnerTask, cancelRunnerTask, jobDir } from './runner.js';
import { paths, nodeBin, CLI_PATH, samePath, hostPath, which } from './paths.js';
import { agyInstalled, notInstalledMessage } from './agy.js';
import { findApp, cancelInApp, conversationCallingDuet, appModels, resolveAppModel, quotaOf, modelsWithQuota, slugOfLabel } from './ag-app.js';
import { getChoice, validate, resolveModel, agyModels } from './models.js';
import { createWorktree, applyWorktree, removeWorktree } from './git.js';
import { parseCheck } from './check.js';
import { formatUsage, normalizeUsage, addUsage, codexQuotaStop, describeCodexQuota, quotaStopPct, describeLimitUse, when, claudeQuotaStop, describeClaudeQuota } from './usage.js';
import { PRETTY, SESSION_WORD, claudeInstalled } from './agents.js';
import { resolveClaudePolicy, antigravityClaudeAllowed, isClaudeModelName, assertAntigravityModelAllowed } from './claude-policy.js';

export const MAX_OPEN_PER_AGENT = 4;
export const MAX_WAIT_SECONDS = 600;
export const DEFAULT_MAX_ROUNDS = 5;
const NO_HAND_ON = 'This session was itself handed a task through duet, so it cannot hand work on (this prevents loops between the two agents). Do the work yourself and put everything in your final answer.';

// ---- round limit ----------------------------------------------------------------------
// One conversation (a task and its follow-ups) may go back and forth this many rounds;
// then duet stops it so the user decides, instead of two agents using up tokens in a loop.

/** Rounds per conversation before duet stops and the user decides. */
export function maxRounds() {
  const fromEnv = Number(process.env.DUET_MAX_ROUNDS);
  if (Number.isInteger(fromEnv) && fromEnv > 0) return fromEnv;
  const pref = hub().getPref('max_rounds');
  return Number.isInteger(pref) && pref > 0 ? pref : DEFAULT_MAX_ROUNDS;
}

export function setMaxRounds(n) {
  const v = Number(n);
  if (!Number.isInteger(v) || v < 1 || v > 50) throw new Error('The round limit must be a whole number from 1 to 50.');
  hub().setPref('max_rounds', v);
  return v;
}

/** Which round of its conversation a task is (the first task is round 1). */
export function roundOf(task) {
  let n = 0;
  for (let t = task; t && n < 1000; t = t.parent_id ? hub().getTask(t.parent_id) : null) {
    if (t.meta.round) return t.meta.round + n;
    n += 1;
  }
  return n;
}

/** The last round this task's conversation may have without asking the user again. */
export const roundLimitOf = (task) => maxRounds() + (task.meta.extra_rounds || 0);

function roundLimitReached(prev, round, limit) {
  const peer = PRETTY[prev.to_agent];
  const wt = prev.meta.worktree && !prev.meta.worktree.closed;
  return [
    `Stopped by duet: this conversation with ${peer} has had ${round} rounds, which is the limit (${limit}). duet stops here so the two agents cannot keep going back and forth and use up tokens.`,
    `Do not continue it another way (no new ask_${prev.to_agent} task for the same work).`,
    `Now tell the user where things stand: what ${peer} did, what you agree on, what is still open${wt ? `, and that its changes are still unapplied in a worktree (task_apply or task_discard ${prev.id})` : ''}.`,
    'Also say plainly why it has not converged: what keeps going wrong, and whether the task, the acceptance criteria or the approach should change. Then ask the user whether to keep going.',
    `Only if the user says to keep going, call task_followup again with user_approval set to the user's own words; that allows ${maxRounds()} more rounds.`,
  ].join('\n');
}

function titleFrom(prompt) {
  const first = prompt.trim().split('\n')[0];
  return first.length > 80 ? first.slice(0, 77) + '...' : first;
}

function quotaReached(stop) {
  return [
    stop.reached
      ? `Stopped by duet: Codex's usage limit is reached; Codex says to try again at ${stop.resetsAt}.`
      : `Stopped by duet: Codex reports its ${stop.name} limit is ${stop.usedPercent}% used${stop.resetsAt ? ` (it resets ${stop.resetsAt})` : ''}, and duet stops handing work to Codex at ${quotaStopPct()}% so the rest stays for the user.`,
    'Tell the user and ask what they want: hand it to Codex anyway (call again with their words as user_approval);',
    'or start it automatically after the reset (call again with resume_after_reset: true and their words as user_approval); or do it yourself.',
  ].join('\n');
}

function agQuotaReached(stop) {
  const others = stop.others.slice(0, 6);
  return [
    `Stopped by duet: Antigravity's quota for ${stop.used.label} is used up${stop.used.resetsAt ? `; it resets at ${when(stop.used.resetsAt)}` : ''}.`,
    `Models in Antigravity that still have quota: ${others.length ? others.map((o) => `${o.label} (model "${o.slug}", ${o.pct}% left)`).join(', ') : 'none'}.`,
    'Tell the user and ask which they want:',
    others.length ? `- use one of those for this task (call again with model, e.g. "${others[0].slug}");` : '',
    '- make one of them the fallback for whenever this happens (set_antigravity_model with fallback);',
    '- or wait: call again with resume_after_reset: true and their words as user_approval, and it starts by itself after the reset.',
  ].filter(Boolean).join('\n');
}

/**
 * Antigravity reports quota per model. If the model a task would use has none left, return what
 * to do: the user's fallback model if it has quota, and the models that still have some.
 */
async function antigravityQuota(model, effort, fallback) {
  const app = findApp();
  if (!app) return null;
  let catalog;
  try { catalog = await appModels(app); } catch { return null; }
  const allowAgClaude = antigravityClaudeAllowed();
  const names = Object.fromEntries((agyModels() || []).map((m) => [m.slug, m.name]));
  const id = resolveAppModel(catalog, { slug: model, effort }, names).model || catalog.default;
  const used = quotaOf(catalog, id);
  if (!used || used.remaining > 0) return null;
  let fb = null;
  if (fallback && (allowAgClaude || !isClaudeModelName(fallback))) {
    const fid = resolveAppModel(catalog, { slug: fallback }, names).model;
    const fq = quotaOf(catalog, fid);
    if (fid && (!fq || fq.remaining > 0) && (allowAgClaude || !isClaudeModelName(fq?.label || fid))) {
      fb = { slug: fallback, label: fq?.label || fallback };
    }
  }
  const others = modelsWithQuota(catalog)
    .filter((m) => allowAgClaude || (!isClaudeModelName(m.label) && !isClaudeModelName(m.model)))
    .map((m) => ({ label: m.label, slug: slugOfLabel(m.label), pct: Math.round(m.quota.remaining * 100) }));
  return { used, fallback: fb, others };
}

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };

/** Whether `task`'s conversation lives where a new task would run now. */
function sameBackend(task) {
  if (task.to_agent === 'claude') return (resolveClaudePolicy().effectiveRuntime === 'cage') === (task.meta.backend === 'cage');
  if (task.to_agent === 'antigravity') return (process.env.DUET_AG_BACKEND !== 'cli' && Boolean(findApp())) === (task.meta.backend === 'app');
  return true;
}

/**
 * The last task of the conversation that a new request from `from` to `to` about `cwd` goes on in,
 * or null for a new conversation. Only the latest one counts: if it is busy or did not end well, an
 * older one is not taken up again, since the user may have left it for a fresh one.
 * Tasks from Cage count only for the caller that holds their control token (`cage_origin`), and if
 * `among` accepts them. Isolated tasks are left out: their conversation belongs to their worktree.
 */
function lastConversation({ from, to, as, cwd, cage_origin, among = () => true }) {
  if (!cwd) return null;
  const folder = realpath(cwd);
  const holder = cage_origin?.controlTokenHash || null;
  const latest = hub().listTasks({ from, to, limit: 500 }).find((t) => t.cwd && !t.meta.worktree && !t.options.isolate && samePath(realpath(t.cwd), folder)
    && Boolean(t.meta.as_claude) === (as === 'claude')
    && (t.meta.cage_origin?.controlTokenHash || null) === holder && among(t));
  const task = latest && refresh(latest);
  return task?.status === 'done' && task.external_id && sameBackend(task) ? task : null;
}

/** What `delegate` needs to go on in the conversation of `task`: the app, the agy CLI, Cage, native Claude, or Codex. */
const sameConversation = (task) => ({
  session_id: task.external_id,
  parent_id: task.id,
  ...(task.meta.backend || task.to_agent === 'antigravity' ? { backend: task.meta.backend || 'cli' } : {}),
  ...(task.meta.as_claude ? { as: 'claude' } : {}),
  ...(task.meta.cage ? { expected_cage: task.meta.cage } : {}),
});

/**
 * Hand over a new request (the ask_ tools). It goes on in the conversation the two agents already
 * have about this folder, so the other agent keeps its context and the user sees one conversation
 * per project instead of one per request. It is still a request of its own: permissions, check and
 * rounds start afresh. opts: as for `delegate`, plus { new_conversation, among }.
 */
export async function ask({ new_conversation, among, ...rest }) {
  const opts = { ...rest, cwd: hostPath(rest.cwd) };
  const prev = new_conversation || opts.isolate || !opts.prompt?.trim() ? null : lastConversation({ ...opts, among });
  if (prev) {
    try {
      return await delegate({ ...opts, ...sameConversation(prev), reuses: prev.id });
    } catch (e) {
      if (!e.staleSession) throw e; // otherwise nothing was started: use a new conversation
    }
  }
  return delegate(opts);
}

/**
 * Create a task for `to` and start it in the background.
 * opts: { from, to, prompt, cwd, title, allow_edits, isolate, model, effort, check, user_approval, session_id, backend, parent_id, worktree, cage_origin, expected_cage, reuses }
 * isolate: work in a fresh git worktree of cwd, so nothing reaches the project until task_apply.
 */
export async function delegate(request) {
  const opts = { ...request, cwd: hostPath(request.cwd) };
  const h = hub();
  const to = opts.to;
  if (process.env.DUET_DELEGATED === '1') throw new Error(NO_HAND_ON);
  if (!AGENTS.includes(to)) throw new Error(`"to" must be one of: ${AGENTS.join(', ')}`);
  if (opts.from === to) throw new Error(`${to} cannot hand a task to itself.`);
  if (!opts.prompt?.trim()) throw new Error('prompt is empty');

  const policy = resolveClaudePolicy();
  const agBackend = opts.backend || process.env.DUET_AG_BACKEND || 'auto';
  let cageBinding = null;
  let cageRecord = null;
  let claudeQuotaScope = 'native';

  if (to === 'claude') {
    if (policy.corrupt) {
      throw new Error(`Claude tasks are paused because duet configuration is corrupted: ${policy.corrupt}`);
    }
    if (policy.effectiveRuntime === 'off') {
      throw new Error('Claude Code is disabled (claudeCode.runtime = off). Choose a runtime first with `node bin/duet.js claude-runtime native|cage`.');
    }
    if (policy.ambiguous) {
      throw new Error(policy.ambiguousReason);
    }

    if (policy.effectiveRuntime === 'cage') {
      if (opts.backend && opts.backend !== 'cage') {
        throw new Error(`Cannot run a "${opts.backend}" Claude task while Claude runtime is set to "cage". Start a new task in Cage instead.`);
      }
      if (opts.isolate || opts.worktree) {
        throw new Error('Isolated git worktrees (`isolate: true`) are not yet enabled for Cage Claude tasks: host worktree `.git` pointers are not valid inside the Cage Linux VM. Refusing to silently downgrade to `allow_edits: true` or share `~/.duet`. Use read-only mode, or run `isolate: true` against Codex/Antigravity on the host.');
      }
      const cageMod = await import('./cage.js');
      try {
        cageBinding = cageMod.preflightCageTask({
          cwd: opts.cwd,
          expectedBinding: opts.session_id ? (opts.expected_cage || null) : null,
          resuming: Boolean(opts.session_id),
          policy,
        });
      } catch (e) { throw Object.assign(e, { staleSession: Boolean(opts.session_id) }); }
      cageRecord = cageMod.bindingRecord(cageBinding);
      claudeQuotaScope = cageBinding.quotaScope;
    } else {
      if (opts.backend === 'cage') {
        throw new Error('Cannot run a Cage task while Claude runtime is set to "native". Switch runtime or start a new native task.');
      }
      if (!claudeInstalled()) {
        const agHint = antigravityClaudeAllowed()
          ? ' Install it, switch to Cage (`duet claude-runtime cage`), or run Claude as a model inside Antigravity (`set_claude_model` with `via: "antigravity"`).'
          : ' Install native Claude Code, or switch runtime with `node bin/duet.js claude-runtime cage|off`.';
        throw new Error(`Claude Code (the claude command) is not installed here.${agHint}`);
      }
    }
  }

  if (to === 'antigravity') {
    if (opts.as === 'claude' && !antigravityClaudeAllowed()) {
      throw new Error('Running Claude models inside Antigravity is blocked by your current Claude runtime policy.');
    }
    if (agBackend !== 'app' && !agyInstalled() && !findApp()) throw new Error(notInstalledMessage());
  }

  const claudeStop = to === 'claude' && opts.from !== 'user' ? claudeQuotaStop(Date.now(), claudeQuotaScope) : null;
  if (claudeStop && !opts.resume_after_reset && !opts.user_approval?.trim()) {
    const agAlt = antigravityClaudeAllowed() ? ', run it as a Claude model in Antigravity instead,' : '';
    throw new Error(`${claudeStop.reached ? `Stopped by duet: Claude's usage limit is reached; it resets at ${claudeStop.resetsAt}.` : `Stopped by duet: Claude reports its ${claudeStop.name} limit is ${claudeStop.usedPercent}% used${claudeStop.resetsAt ? ` (it resets ${claudeStop.resetsAt})` : ''}, and duet stops handing work to Claude at ${quotaStopPct()}% so the rest stays for the user.`} Tell the user and ask: hand it over anyway (their words as user_approval), start it by itself after the reset (resume_after_reset: true with their words as user_approval)${agAlt} or do it yourself.`);
  }

  // An explicit model/effort wins; otherwise use what the user chose for this side.
  const choice = getChoice(to);
  // In Cage mode, ignore any legacy `via: 'antigravity'` model preference saved for `claude`.
  const effectiveChoice = (to === 'claude' && policy.effectiveRuntime === 'cage' && choice?.via === 'antigravity') ? null : choice;
  const rawModel = opts.model && opts.model !== 'default' ? opts.model : (opts.model === 'default' ? null : effectiveChoice?.model);
  if (to === 'antigravity' && rawModel) assertAntigravityModelAllowed(rawModel);
  const model = rawModel ? resolveModel(to, rawModel) : null;
  if (to === 'antigravity' && model) assertAntigravityModelAllowed(model);
  const effort = opts.effort && opts.effort !== 'default' ? opts.effort : (opts.effort === 'default' ? null : effectiveChoice?.effort);
  validate(to, { model, effort, via: to === 'claude' && policy.effectiveRuntime === 'cage' ? 'cage' : undefined });
  if (opts.isolate && !opts.cwd && !opts.worktree) throw new Error('isolate needs cwd (a folder inside a git repository).');
  const check = opts.check?.trim() || null;
  if (check) parseCheck(check); // refuse a check that would not run, now rather than after the work
  const approved = opts.user_approval?.trim() || null;
  if (opts.resume_after_reset && !approved) throw new Error('resume_after_reset needs the user\'s OK: ask the user first, then pass their words as user_approval.');
  let startAt = null;
  let useModel = model;
  let useEffort = effort;
  let fallbackNote = null;
  // Codex reports how much of the account's limits is used; stop before they run out.
  const quotaStop = to === 'codex' && opts.from !== 'user' ? codexQuotaStop() : null;
  if (quotaStop) {
    if (opts.resume_after_reset) startAt = Math.max(Date.now(), quotaStop.untilMs || 0) + 60000;
    else if (!approved) throw new Error(quotaReached(quotaStop));
  }
  if (claudeStop && opts.resume_after_reset) startAt = Math.max(Date.now(), claudeStop.untilMs || 0) + 60000;
  // Antigravity reports quota per model: switch to the user's fallback model, or stop and ask.
  const agFallback = opts.model ? null : (antigravityClaudeAllowed() || !isClaudeModelName(choice?.fallback) ? choice?.fallback : null);
  const agStop = to === 'antigravity' && opts.from !== 'user' && agBackend !== 'cli' ? await antigravityQuota(model, effort, agFallback) : null;
  if (agStop) {
    if (agStop.fallback) {
      useModel = agStop.fallback.slug;
      useEffort = null;
      fallbackNote = `Antigravity's quota for ${agStop.used.label} is used up${agStop.used.resetsAt ? ` (resets ${when(agStop.used.resetsAt)})` : ''}, so this task uses the fallback model the user chose: ${agStop.fallback.label}.`;
    } else if (opts.resume_after_reset) startAt = Math.max(Date.now(), agStop.used.resetsAt || 0) + 60000;
    else if (!approved) throw new Error(agQuotaReached(agStop));
  }
  if (h.countOpen(to) >= MAX_OPEN_PER_AGENT) {
    throw new Error(`${to} already has ${MAX_OPEN_PER_AGENT} open duet tasks. Wait for one to finish (task_list) or cancel one.`);
  }
  // A conversation in the Antigravity app runs without DUET_DELEGATED (the app starts
  // duet's MCP server once for all its conversations), so check whether the caller is one
  // that duet itself started: it then has a duet tool call in flight.
  if (opts.from === 'antigravity') {
    const inApp = h.listTasks({ to: 'antigravity', status: 'running', limit: 20 }).filter((t) => t.meta.backend === 'app' && t.external_id);
    if (inApp.length && await conversationCallingDuet(inApp.map((t) => t.external_id))) throw new Error(NO_HAND_ON);
  }
  if (opts.session_id) h.listTasks({ to, status: 'open', limit: 50 }).forEach(refresh); // a task whose runner died does not hold its conversation
  const isolated = Boolean(opts.isolate || opts.worktree);
  const resolvedBackend = to === 'claude' ? (cageBinding ? 'cage' : 'claude-code') : (opts.backend || undefined);
  let task = h.createTask({
    from: opts.from,
    to,
    title: opts.title || titleFrom(opts.prompt),
    prompt: opts.prompt,
    cwd: cageBinding ? cageBinding.realCwd : (opts.cwd ? path.resolve(opts.cwd) : null),
    options: {
      allow_edits: Boolean(opts.allow_edits || isolated), // isolated work is safe to edit
      ...(isolated ? { isolate: true } : {}),
      ...(useModel ? { model: useModel } : {}),
      ...(useEffort ? { effort: useEffort } : {}),
      ...(check ? { check } : {}),
      ...(startAt ? { start_at: startAt } : {}),
      ...(opts.allowed_paths?.length ? { allowed_paths: opts.allowed_paths.map(String) } : {}),
      ...(Number(opts.timeout_minutes) > 0 ? { timeout_minutes: Number(opts.timeout_minutes) } : {}),
      ...(opts.session_id ? { session_id: opts.session_id } : {}),
      ...(resolvedBackend ? { backend: resolvedBackend } : {}),
    },
    parentId: opts.parent_id || null,
  });
  // A follow-up continues the same conversation, so it lives in the same app project.
  const parent = opts.parent_id ? h.getTask(opts.parent_id) : null;
  const inherited = Object.fromEntries(['codex_project', 'ag_project', 'cage_origin'].filter((k) => parent?.meta[k]).map((k) => [k, parent.meta[k]]));
  task = h.updateTask(task.id, { meta: {
    ...inherited,
    round: opts.round || 1,
    ...(opts.reuses ? { reuses: opts.reuses } : {}),
    ...(opts.extra_rounds ? { extra_rounds: opts.extra_rounds } : {}),
    ...(opts.more_rounds ? { more_rounds: opts.more_rounds } : {}),
    ...((quotaStop || agStop || claudeStop) && approved ? { quota_override: { ...(quotaStop || claudeStop || { name: agStop.used.label }), waited: Boolean(startAt), user_said: approved.slice(0, 500) } } : {}),
    ...(fallbackNote ? { model_fallback: fallbackNote } : {}),
    ...(opts.as === 'claude' ? { as_claude: true } : {}),
    ...(startAt ? { waiting_until: startAt } : {}),
    ...(resolvedBackend && to === 'claude' ? { backend: resolvedBackend, quota_scope: claudeQuotaScope } : {}),
    ...(cageRecord ? { cage: cageRecord } : {}),
    ...(opts.cage_origin ? { cage_origin: opts.cage_origin } : {}),
  } });
  if (isolated) {
    try {
      const wt = opts.worktree || createWorktree(task.cwd, path.join(jobDir(task.id), 'worktree'));
      task = h.updateTask(task.id, { meta: { worktree: wt } });
    } catch (e) {
      h.updateTask(task.id, { status: 'failed', error: e.message });
      throw e;
    }
  }
  return startRunner(task, RUNNER[to]);
}
const RUNNER = { codex: '_run-codex', antigravity: '_run-agy', claude: '_run-claude' };

/**
 * Continue the same Codex thread / Antigravity conversation / Claude Code session as an earlier task.
 * After maxRounds() rounds an agent is stopped until the user agrees to go on; it then
 * passes the user's words as user_approval. Follow-ups the user starts (from 'user') are not limited.
 */
export async function followUp({ from, taskId, prompt, allow_edits, model, effort, check, allowed_paths, timeout_minutes, user_approval, resume_after_reset, cage_origin }) {
  const prev = hub().getTask(taskId);
  if (!prev) throw new Error(`No task ${taskId}`);
  const open = refresh(prev);
  if (!TERMINAL.has(open.status)) throw new Error(`Task ${taskId} is still ${open.status}; wait for it before following up.`);
  if (!open.external_id) throw new Error(`Task ${taskId} has no ${prev.to_agent} session to continue.`);
  const wt = prev.meta.worktree;
  if (wt?.closed) throw new Error(`Task ${taskId}'s worktree was already ${wt.closed}. Start a new task instead.`);

  // Enforce runtime continuity: never pass a native Claude session to Cage or vice versa.
  const policy = resolveClaudePolicy();
  if (prev.to_agent === 'claude') {
    const prevBackend = prev.meta?.backend || null;
    if (policy.corrupt) throw new Error(`Cannot follow up while duet configuration is corrupted: ${policy.corrupt}`);
    if (policy.effectiveRuntime === 'off') throw new Error('Cannot follow up: Claude Code is currently disabled (claudeCode.runtime = off).');
    if (policy.effectiveRuntime === 'cage') {
      if (prevBackend !== 'cage') {
        throw new Error(`Cannot follow up task ${taskId}: it ran in ${prevBackend || 'native host Claude Code (legacy)'}, which cannot be resumed inside Cage. Start a new task in Cage instead (you can pass project background via your prompt or ShiftNote).`);
      }
      const { hasCageBinding } = await import('./cage.js');
      if (!hasCageBinding(prev.meta?.cage)) {
        throw new Error(`Cannot follow up task ${taskId}: its Cage binding metadata (environment, project identity, or stable account ID) is missing. Start a new task in Cage instead.`);
      }
    } else if (policy.effectiveRuntime === 'native' && prevBackend === 'cage') {
      throw new Error(`Cannot follow up task ${taskId}: it ran in Claude Cage, which cannot be resumed in native Claude Code. Switch back to Cage or start a new native task instead.`);
    }
  }
  if (prev.to_agent === 'antigravity' && prev.meta?.as_claude && !antigravityClaudeAllowed()) {
    throw new Error(`Cannot follow up task ${taskId}: it used a Claude model inside Antigravity, which is blocked by your current Claude runtime policy. Start a new task instead.`);
  }

  const round = roundOf(prev) + 1;
  let extra = prev.meta.extra_rounds || 0;
  let moreRounds = null;
  if (round > roundLimitOf(prev)) {
    const said = user_approval?.trim();
    if (from !== 'user' && !said) throw new Error(roundLimitReached(prev, round - 1, roundLimitOf(prev)));
    // Another full set of rounds from here.
    extra = round - 1;
    moreRounds = { after_round: round - 1, by: from === 'user' ? 'the user (duet CLI)' : 'the user, via the agent', user_said: said ? said.slice(0, 500) : null };
  }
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
    // The same check as before, unless a new one is given ("" drops it).
    check: check === undefined ? prev.options.check : check,
    allowed_paths: allowed_paths ?? prev.options.allowed_paths,
    timeout_minutes: timeout_minutes ?? prev.options.timeout_minutes,
    user_approval,
    resume_after_reset,
    ...sameConversation(open),
    ...(cage_origin ? { cage_origin } : {}),
    ...(wt ? { worktree: wt } : {}), // a redo continues in the same worktree
    round,
    extra_rounds: extra,
    ...(moreRounds ? { more_rounds: moreRounds } : {}),
  });
}

function closeWorktree(wt, how) {
  for (const t of hub().tasksWithWorktree(wt.path)) {
    const updated = hub().updateTask(t.id, { meta: { worktree: { ...t.meta.worktree, closed: how } } });
    writeFinal(updated); // every round has its own cached view of this shared worktree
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
  const now = refreshRunnerTask(task);
  if (TERMINAL.has(now.status)) writeFinal(now); // its runner died without reporting
  return now;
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

const stopping = new Set();
/** Resolves once every stop that `cancel` sent to the Antigravity app has arrived or failed. Wait for it before exiting. */
export const stopsSent = () => Promise.all([...stopping]);

export function cancel(taskId) {
  const task = hub().getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  if (TERMINAL.has(task.status)) return task;
  const cancelled = cancelRunnerTask(task);
  // Stop live Antigravity app conversations directly too: on Windows, terminating the runner
  // does not fire a POSIX SIGTERM handler inside `_run-agy`.
  if (task.to_agent === 'antigravity' && task.meta?.backend === 'app' && task.external_id) {
    const app = findApp();
    if (app) {
      const sent = cancelInApp(app, task.external_id).catch(() => {}).finally(() => stopping.delete(sent));
      stopping.add(sent);
    }
  }
  // Clean up any Cage active-run marker immediately on cancel.
  try { fs.rmSync(path.join(paths.cageActiveDir, `${taskId}.json`), { force: true }); } catch { /* ignore */ }
  writeFinal(cancelled);
  return cancelled;
}

// ---- waiting without spending tokens --------------------------------------------------------

/** Write a finished task's details where `duet await` can read them without opening the database. */
export function writeFinal(task, text) {
  if (!task || !TERMINAL.has(task.status)) return;
  try { fs.writeFileSync(path.join(jobDir(task.id), 'final.json'), JSON.stringify({ status: task.status, text: text ?? describe(task) })); } catch { /* await falls back to the database */ }
}

/**
 * The command an agent runs in the background to be told when a task ends (no model calls while it waits).
 * On Windows the agent's shell may be PowerShell, cmd or Git Bash. A plain `node` works in all of them;
 * a quoted program does not start in PowerShell without `&`, which Git Bash (Claude Code's shell) refuses.
 */
export function awaitCommand(task, { platform = process.platform, node = nodeBin(), onPath = which('node') } = {}) {
  const rest = `--disable-warning=ExperimentalWarning "${CLI_PATH}" await ${task.id}`;
  if (platform !== 'win32') return `"${node}" ${rest}`;
  if (onPath && samePath(onPath, node)) return `node ${rest}`;
  return `${task.from_agent === 'claude' ? '' : '& '}"${node}" ${rest}`;
}

/**
 * Block until the task ends, then print its details. A line on stderr now and then shows it is
 * alive. Exit code: 0 finished, 1 no such task, 124 --timeout passed (the task keeps running).
 */
export async function awaitTask(id, { timeoutSec = null, log = () => {} } = {}) {
  const timeoutMs = timeoutSec === null ? Infinity : timeoutSec * 1000;
  if (timeoutSec !== null && (!Number.isFinite(timeoutMs) || timeoutMs <= 0)) {
    throw new Error('--timeout must be a positive number of seconds.');
  }
  const heartbeat = Number(process.env.DUET_AWAIT_HEARTBEAT_SEC);
  const beat = Number.isFinite(heartbeat) && heartbeat > 0 ? heartbeat * 1000 : 60000;
  const file = path.join(paths.jobsDir, id, 'final.json');
  const start = Date.now();
  let nextBeat = start + beat;
  for (;;) {
    try {
      const cached = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (TERMINAL.has(cached.status) && typeof cached.text === 'string' && cached.text) {
        process.stdout.write(`${cached.text}\n`);
        return 0;
      }
    } catch { /* not finished yet or the file is incomplete */ }
    let t;
    try {
      // A sandbox may allow reading the result file but not opening SQLite.
      t = refresh(hub().getTask(id));
      if (!t) { log(`No task ${id}.`); return 1; }
    } catch {
      if (!fs.existsSync(path.dirname(file))) { log(`No task ${id}.`); return 1; }
    }
    if (t && TERMINAL.has(t.status)) {
      const text = describe(t);
      writeFinal(t, text); // best effort: do not depend on being able to write the cache
      process.stdout.write(`${text}\n`);
      return 0;
    }
    const now = Date.now();
    const remaining = timeoutMs - (now - start);
    if (remaining <= 0) { log(`[duet] ${id} is still running after ${timeoutSec}s; it goes on in the background.`); return 124; }
    if (now >= nextBeat) { log(`[duet] ${Math.round((now - start) / 1000)}s: ${id} still running`); nextBeat = now + beat; }
    await sleep(Math.min(2000, beat, remaining));
  }
}

/** Where the user can open this task's conversation themselves. */
export function whereShown(task) {
  const m = task.meta || {};
  if (task.to_agent === 'claude') {
    if (m.backend === 'cage') {
      const proj = m.cage?.projectName ? `, project "${m.cage.projectName}"` : '';
      const acct = m.cage?.accountLabel ? `, account "${m.cage.accountLabel}"` : '';
      return task.external_id
        ? `Claude Cage (isolated Linux environment${proj}${acct}); continue via task_followup or open inside Cage (session ${task.external_id})`
        : `Claude Cage (isolated Linux environment${proj}${acct})`;
    }
    return task.external_id ? `Claude Code, not listed in the Claude app by itself; to open it there: \`claude --desktop --resume ${task.external_id}\`${task.cwd ? ` (run in ${task.cwd})` : ''}, or in a terminal: \`claude --resume ${task.external_id}\`` : 'Claude Code';
  }
  if (m.as_claude && m.backend === 'app') return `the Antigravity app${m.ag_project ? `, project "${m.ag_project.name}"` : ''} (a Claude model in Antigravity)`;
  if (task.to_agent === 'codex') {
    if (m.backend === 'exec') return 'not in the Codex app (ran with codex exec)';
    if (m.backend === 'app-server') return `the Codex app${m.codex_project ? `, project "${m.codex_project.name}"` : ''}`;
    return null;
  }
  if (m.backend === 'app') return `the Antigravity app${m.ag_project ? `, project "${m.ag_project.name}"` : ''}`;
  if (m.backend === 'cli') return 'not in the Antigravity app (ran with the agy CLI because the app was not running)';
  return null;
}

/** Token usage summed over a task and the rounds before it in the same conversation. */
function conversationUsage(task) {
  let usage = null;
  let rounds = 0;
  for (let t = task; t && rounds < 1000; t = t.parent_id ? hub().getTask(t.parent_id) : null) {
    usage = addUsage(usage, normalizeUsage(t.meta.usage));
    rounds += 1;
  }
  return { usage, rounds };
}

/** Whether this task's conversation already served an earlier request. */
function isReused(task) {
  for (let t = task, n = 0; t && n < 1000; t = t.parent_id ? hub().getTask(t.parent_id) : null, n += 1) if (t.meta.reuses) return true;
  return false;
}

/** Human/agent-readable view of a task. */
export function describe(task, { full = true } = {}) {
  if (!task) return 'No such task.';
  const targetLabel = task.meta?.as_claude
    ? 'claude (in Antigravity)'
    : task.to_agent === 'claude' && task.meta?.backend === 'cage'
      ? 'claude (in Cage)'
      : task.to_agent;
  const lines = [
    `Task ${task.id} — ${task.from_agent} → ${targetLabel} — ${task.status.toUpperCase()}`,
    `Title: ${task.title}`,
    `Access: ${task.options.allow_edits ? 'may edit files' : 'read-only'}`,
  ];
  if (task.cwd) lines.push(`Folder: ${task.cwd}`);
  const wt = task.meta.worktree;
  if (wt) lines.push(`Worktree: ${wt.path} (${wt.closed || 'changes not applied yet: task_apply / task_followup / task_discard'})`);
  if (task.external_id) lines.push(`${SESSION_WORD[task.to_agent] || 'Session'}: ${task.external_id}`);
  const where = whereShown(task);
  if (where) lines.push(`Shown in: ${where}`);
  if (task.meta.model || task.options.model) lines.push(`Model: ${task.options.model || task.meta.model}${task.options.effort ? `, thinking ${task.options.effort}` : ''}`);
  if (task.options.check) {
    const c = task.meta.check;
    lines.push(`Check: \`${task.options.check}\`${!c ? (TERMINAL.has(task.status) ? ' (not run)' : '') : !c.ran ? ` (${c.note})` : c.ok ? ' PASSED' : ' FAILED'}`);
  }
  if (task.meta.model_fallback) lines.push(`Model switch: ${task.meta.model_fallback}`);
  if (!TERMINAL.has(task.status) && task.meta.waiting_until > Date.now()) lines.push(`Waiting: starts by itself at ${when(task.meta.waiting_until)}, after the limit resets (the user agreed)`);
  if (task.meta.usage) lines.push(`Tokens: ${formatUsage(task.meta.usage)}${task.meta.cost_usd ? `; Claude Code's cost estimate: $${task.meta.cost_usd.toFixed(2)}` : ''}`);
  if (task.meta.model_used && task.meta.model_used !== task.options.model) lines.push(`Model used: ${task.meta.model_used}${task.options.model ? ` (asked for ${task.options.model})` : ''}`);
  const limitUse = describeLimitUse(task.meta.limit_used);
  if (limitUse) lines.push(`${PRETTY[task.to_agent] || 'Codex'} limits used by this task: ${limitUse}`);
  const chain = conversationUsage(task);
  if (chain.rounds > 1 && chain.usage) lines.push(`Tokens in this conversation so far (${chain.rounds} rounds): ${formatUsage(chain.usage)}`);
  if (task.to_agent === 'codex' && TERMINAL.has(task.status)) {
    const q = describeCodexQuota();
    if (q) lines.push(`Codex limits: ${q}`);
  }
  if (task.to_agent === 'claude' && TERMINAL.has(task.status)) {
    const scope = task.meta?.quota_scope || (task.meta?.backend === 'cage' ? task.meta?.cage?.quotaScope : 'native');
    const q = describeClaudeQuota(null, scope);
    if (q) lines.push(`Claude limits${task.meta?.backend === 'cage' ? ' (Cage)' : ''}: ${q}`);
  }
  if (task.parent_id) lines.push(task.meta.reuses ? `Conversation: goes on in the one of ${task.parent_id} (same project)` : `Follows up: ${task.parent_id}`);
  const round = roundOf(task);
  const limit = roundLimitOf(task);
  lines.push(`Round: ${round} of ${limit} ${isReused(task) ? 'for this request' : 'in this conversation'}${task.meta.more_rounds ? ` (the user allowed more after round ${task.meta.more_rounds.after_round})` : ''}`);
  lines.push(`Created: ${task.created_at}${task.finished_at ? `  Finished: ${task.finished_at}` : ''}`);
  if (!TERMINAL.has(task.status) && task.meta.steps) lines.push(`Progress: ${task.meta.steps} steps so far`);
  if (full && task.result) lines.push('', 'Result:', task.result);
  if (full && task.error) lines.push('', 'Error:', task.error);
  if (full && TERMINAL.has(task.status) && round >= limit) {
    lines.push('', `[duet] That was the last round allowed (${limit}). Do not send another task_followup now: report to the user where things stand and ask whether to keep going. Continue only if the user says so, passing their words as user_approval.`);
  }
  return lines.join('\n');
}
