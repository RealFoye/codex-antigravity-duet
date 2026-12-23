// Shared plumbing for running an agent CLI (codex / agy) in a detached
// background process, so a long job survives the MCP call that started it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, nodeBin, CLI_PATH, spawnCmd, stopProcessTree, realpathNative, IS_WIN } from './paths.js';
import { hub } from './hub.js';
import { snapshot, changesSince, worktreeChanges } from './git.js';

export function jobDir(taskId) {
  return ensureDir(path.join(paths.jobsDir, taskId));
}

/** The text an agent gets for a task that goes on in an earlier conversation. */
export function promptText(task) {
  if (!task.meta?.reuses) return task.prompt;
  return `[duet] A new request in this conversation; the earlier ones are finished. Files may have changed since then, so read them again instead of relying on what you saw before.\n\n${task.prompt}`;
}

/** The conversation a new request was to go on in is gone (deleted in the app, say): begin a new one. */
export function startOver(task) {
  const { session_id: gone, ...options } = task.options;
  return hub().updateTask(task.id, { options, parent_id: null, meta: { reuses: null, conversation_gone: gone } });
}

/** Where the agent works: its isolated worktree, the task's folder, or an empty scratch folder. */
export function workDir(task) {
  const wt = task.meta?.worktree;
  if (wt) {
    // Never fall back to the project folder: an isolated task must not touch it.
    if (wt.closed) throw new Error(`This task's worktree was already ${wt.closed}.`);
    if (!fs.existsSync(wt.cwd)) throw new Error(`This task's isolated worktree is missing (${wt.cwd}); refusing to run in the project folder instead.`);
    return wt.cwd;
  }
  if (task.cwd && fs.existsSync(task.cwd)) return task.cwd;
  return ensureDir(path.join(jobDir(task.id), 'work'));
}

// ---- change tracking (edit tasks only) ---------------------------------------

const INLINE_DIFF_LIMIT = 15000;

/**
 * Call before the agent runs. Returns what finishChanges needs. Read-only tasks are
 * only tracked with `always` (for an agent that cannot be stopped from editing).
 */
export function beginChanges(task, { always = false } = {}) {
  if (!task.options.allow_edits && !always) return null;
  if (task.meta.worktree) return { worktree: task.meta.worktree };
  try { return { snap: snapshot(workDir(task)) }; } catch { return { snap: null }; }
}

/** Call after the agent ran. Saves the diff and returns a block to append to the result. */
export function finishChanges(task, tracker) {
  if (!tracker) return '';
  const readOnly = !task.options.allow_edits;
  let changes;
  try {
    if (tracker.worktree) changes = worktreeChanges(tracker.worktree);
    else if (tracker.snap) changes = changesSince(tracker.snap);
    else if (readOnly) return '';
    else return '\n\n---\n[duet] This folder is not a git repository (or has no commits), so duet could not list the changes; rely on the report above.';
  } catch (e) {
    return readOnly ? '' : `\n\n---\n[duet] Could not collect the changes: ${e.message}`;
  }
  const where = tracker.worktree
    ? `in an isolated worktree, NOT yet applied to ${tracker.worktree.root}`
    : `already in ${tracker.snap.root}`;
  if (!changes.diff.trim()) return readOnly ? '' : `\n\n---\n[duet] No file changes (${where}).`;
  const file = path.join(jobDir(task.id), 'changes.diff');
  fs.writeFileSync(file, changes.diff);
  const outside = outsideAllowed(task, changes);
  const lines = [
    '', '', '---',
    readOnly
      ? `[duet] WARNING: this was a read-only task, but these files changed while it ran (${where}):`
      : `[duet] Files changed by this task (${where}):`,
    ...changes.files.map((f) => `  ${f}`),
    `Full diff: ${file}`,
    ...(outside.length ? [`[duet] Outside the allowed paths (${task.options.allowed_paths.join(', ')}): ${outside.join(', ')}. Check whether these changes were needed.`] : []),
  ];
  if (readOnly && tracker.snap) lines.push(`To undo exactly these changes: git -C "${tracker.snap.root}" apply -R "${file}"`);
  if (changes.diff.length <= INLINE_DIFF_LIMIT) lines.push('```diff', changes.diff.trimEnd(), '```');
  else lines.push(`(The diff is ${Math.round(changes.diff.length / 1024)} KB; read the file above to review it.)`);
  if (!readOnly) {
    lines.push(tracker.worktree
      ? `Next: review it, then task_apply to bring it into the project, task_followup to ask for a redo, or task_discard to drop it.`
      : 'Next: review it; use task_followup to ask for changes.');
  }
  return lines.join('\n');
}

/** "src", "src/**", "test/*.js", "a.txt": a folder (and all inside it), a file, or a glob. */
function matchesPath(name, pattern) {
  const p = pattern.replace(/^\.\//, '').replace(/\/+$/, '');
  if (!p || p === '.') return true;
  if (name === p || name.startsWith(`${p}/`)) return true;
  if (!p.includes('*')) return false;
  const re = new RegExp(`^${p.split('**').map((part) => part.split('*').map((x) => x.replace(/[.+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')).join('.*')}$`);
  return re.test(name);
}

/** Changed files outside task.options.allowed_paths (paths relative to the task's folder). */
export function outsideAllowed(task, changes) {
  const allowed = task.options?.allowed_paths;
  if (!allowed?.length || !changes?.names?.length) return [];
  const real = realpathNative;
  // Changed names are relative to the repository (or worktree) root; allowed paths to the task's folder.
  const projectRoot = real(task.meta?.worktree ? task.meta.worktree.root : changes.root);
  const base = real(task.cwd || projectRoot);
  const rel = allowed.map((a) => path.relative(projectRoot, path.resolve(base, a)).split(path.sep).join('/'));
  return changes.names.filter((n) => !rel.some((r) => matchesPath(n, r)));
}

// ---- keeping a task in bounds: time, silence, repeated commands --------------------------

const minutes = (v, fallback) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : fallback; };

/** A task's limits: total minutes, minutes without any activity, and how often one command may repeat. */
export function taskLimits(task) {
  return {
    totalMin: minutes(task.options?.timeout_minutes, minutes(process.env.DUET_TASK_TIMEOUT_MIN, 60)),
    idleMin: minutes(process.env.DUET_IDLE_TIMEOUT_MIN, 20),
    repeat: Math.max(2, Math.floor(minutes(process.env.DUET_REPEAT_LIMIT, 8))),
  };
}

/**
 * Watches a running task and calls stop(reason) once when it runs too long, goes quiet too
 * long, or runs the same command over and over (an agent going in circles).
 * Call touch() on any activity and command(cmd) for each command it runs.
 */
export function watchdog(task, stop) {
  const lim = taskLimits(task);
  let last = Date.now();
  let stopped = null;
  const counts = new Map();
  const fire = (reason, detail) => {
    if (stopped) return;
    stopped = { reason, detail, limits: lim };
    try { stop(stopped); } catch { /* best effort */ }
  };
  const total = setTimeout(() => fire('time', `it ran for ${lim.totalMin} minutes, the time limit for one task`), lim.totalMin * 60000);
  const idleMs = lim.idleMin * 60000;
  const quiet = setInterval(() => { if (Date.now() - last > idleMs) fire('idle', `nothing happened for ${lim.idleMin} minutes`); }, Math.min(30000, Math.max(250, idleMs / 4)));
  return {
    touch() { last = Date.now(); },
    command(cmd) {
      last = Date.now();
      const key = String(cmd || '').trim();
      if (!key) return;
      const n = (counts.get(key) || 0) + 1;
      counts.set(key, n);
      if (n >= lim.repeat) fire('loop', `it ran the same command ${n} times (${key.slice(0, 160)}), which looks like going in circles`);
    },
    get stopped() { return stopped; },
    done() { clearTimeout(total); clearInterval(quiet); },
  };
}

/** The error for a task the watchdog stopped. */
export function stoppedError(agent, s) {
  return [
    `Stopped by duet: ${s.detail}.`,
    `What ${agent} did so far is in the result above and in its session. Tell the user. To go on, task_followup continues the same session${s.reason === 'time' ? ' (pass timeout_minutes for a longer limit)' : ''}; if it was going in circles, say what to do differently.`,
  ].join('\n');
}

/** What every agent that is handed a task is told about working unattended. */
export function workerRules(task) {
  return [
    'Nobody can answer questions while you work: do not stop to ask whether to go on or which option to take. Make a reasonable choice, finish the whole task, and say in your report what you chose and why. Stop early only if something outside your control blocks you, and say what.',
    task.options?.allowed_paths?.length ? `Only change files under: ${task.options.allowed_paths.join(', ')} (relative to the task's folder). Changes anywhere else are reported to whoever handed you this task.` : '',
  ].filter(Boolean);
}

/** A note when an answer ends with a question that nobody was there to answer. */
export function questionNote(answer) {
  const last = String(answer || '').trim().split('\n').map((l) => l.replace(/[*_`>#\s]+$/g, '').trim()).filter(Boolean).pop() || '';
  if (!/[?？]$/.test(last)) return '';
  return '\n\n[duet] The answer ends with a question, and nobody was there to answer it while the task ran. If it needs the user\'s decision, ask the user; otherwise reply with task_followup and your decision.';
}

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Environment for a delegated agent. DUET_DELEGATED tells any duet MCP server
 * started inside it to refuse handing work on, so two agents can't ping-pong.
 */
export function delegatedEnv(task) {
  const env = { ...process.env, DUET_DELEGATED: '1' };
  // Hooks can run before the agent sees the prompt. Scope the flag to this
  // child so concurrent tasks and follow-ups use their own access mode.
  if (!task.options.allow_edits) env.SHIFTNOTE_READ_ONLY = '1';
  return env;
}

/**
 * A task the user agreed to start after a usage limit resets waits here, in its own background
 * process, until then. Returns false if it was cancelled while waiting.
 */
export async function waitForStart(taskId) {
  const at = hub().getTask(taskId)?.options?.start_at;
  if (!at || at <= Date.now()) return true;
  hub().updateTask(taskId, { meta: { waiting_until: at, runner_pid: process.pid } });
  while (Date.now() < at) {
    await new Promise((r) => setTimeout(r, Math.min(30000, Math.max(1000, at - Date.now()))));
    if (hub().getTask(taskId)?.status !== 'running') return false;
  }
  return true;
}

/** Launch `duet <subcommand> <task id>` detached. Returns immediately. */
export function startRunner(task, subcommand) {
  const dir = jobDir(task.id);
  const log = fs.openSync(path.join(dir, 'runner.log'), 'a');
  const child = spawn(nodeBin(), ['--disable-warning=ExperimentalWarning', CLI_PATH, subcommand, task.id], {
    detached: true,
    windowsHide: true,
    stdio: ['ignore', log, log],
    env: process.env,
  });
  child.unref();
  fs.closeSync(log);
  return hub().updateTask(task.id, { status: 'running', meta: { runner_pid: child.pid, started_at: new Date().toISOString() } });
}

/** Mark a task failed if its runner died without reporting (crash, reboot, kill -9). */
export function refreshRunnerTask(task) {
  if (task.status !== 'running') return task;
  const pid = task.meta.runner_pid;
  if (!pid) {
    // Started by duet 0.1 (which drove the Antigravity app directly); nothing will ever finish it.
    return hub().updateTask(task.id, { status: 'failed', error: 'Started by an older duet version that is no longer supported. Run the task again.' });
  }
  if (!isAlive(pid)) {
    const latest = hub().getTask(task.id); // it may have finished in the meantime
    if (latest.status !== 'running') return latest;
    return hub().updateTask(task.id, { status: 'failed', error: `The runner exited without reporting a result. See ${path.join(jobDir(task.id), 'runner.log')}` });
  }
  return task;
}

export function cancelRunnerTask(task) {
  // Record the cancel first, so a runner that notices its child dying cannot report a failure over it.
  const cancelled = hub().updateTask(task.id, { status: 'cancelled', error: 'Cancelled.' });
  // The runner first: it stops the turn in the app (Codex turn / Antigravity conversation) where it can.
  for (const pid of [task.meta.runner_pid, task.meta.child_pid]) {
    if (isAlive(pid)) stopProcessTree(pid, { forceAfterMs: IS_WIN ? 0 : 0 });
  }
  return cancelled;
}

/**
 * Run a CLI that prints JSON lines on stdout. Every parsed line goes to onEvent and
 * is appended to events.jsonl. Resolves with the exit code and the stderr tail.
 */
export function runJsonl(bin, args, { cwd, input = null, env, eventsFile, onEvent, onSpawn }) {
  return new Promise((resolve) => {
    const events = fs.createWriteStream(eventsFile, { flags: 'a' });
    let child;
    try {
      child = spawnCmd(bin, args, { cwd, env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
    } catch (e) {
      events.end();
      resolve({ code: -1, stderr: '', spawnError: e.message });
      return;
    }
    if (child.pid) onSpawn?.(child.pid);
    if (input !== null) child.stdin.end(input);

    let buf = '';
    let stderr = '';
    let spawnError = null;
    const flush = (line) => {
      line = line.trim();
      if (!line) return;
      events.write(line + '\n');
      let ev;
      try { ev = JSON.parse(line); } catch { return; }
      try { onEvent?.(ev); } catch { /* a bad event must not kill the run */ }
    };
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr = (stderr + c).slice(-8000); });
    child.on('error', (e) => { spawnError = e.message; });
    child.on('close', (code) => {
      flush(buf);
      events.end();
      resolve({ code: spawnError ? -1 : code, stderr, spawnError });
    });
  });
}

export const tail = (s, n = 15) => s.trim().split('\n').slice(-n).join('\n');
