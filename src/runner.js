// Shared plumbing for running an agent CLI (codex / agy) in a detached
// background process, so a long job survives the MCP call that started it.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, nodeBin, CLI_PATH } from './paths.js';
import { hub } from './hub.js';
import { snapshot, changesSince, worktreeChanges } from './git.js';

export function jobDir(taskId) {
  return ensureDir(path.join(paths.jobsDir, taskId));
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
  const lines = [
    '', '', '---',
    readOnly
      ? `[duet] WARNING: this was a read-only task, but these files changed while it ran (${where}):`
      : `[duet] Files changed by this task (${where}):`,
    ...changes.files.map((f) => `  ${f}`),
    `Full diff: ${file}`,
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

export function isAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

/**
 * Environment for a delegated agent. DUET_DELEGATED tells any duet MCP server
 * started inside it to refuse handing work on, so two agents can't ping-pong.
 */
export function delegatedEnv() {
  return { ...process.env, DUET_DELEGATED: '1' };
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
    if (isAlive(pid)) { try { process.kill(pid, 'SIGTERM'); } catch { /* already gone */ } }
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
      child = spawn(bin, args, { cwd, env, stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'] });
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
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) { flush(buf.slice(0, nl)); buf = buf.slice(nl + 1); }
    });
    child.stderr.on('data', (c) => { stderr = (stderr + c).slice(-8000); });
    child.on('error', (e) => { spawnError = e.message; });
    child.on('close', (code) => {
      flush(buf);
      events.end();
      resolve({ code: spawnError ? -1 : code, stderr, spawnError });
    });
  });
}

export const tail = (s, n = 15) => s.trim().split('\n').slice(-n).join('\n');
