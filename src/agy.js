// Antigravity side: run a task with the official Antigravity CLI in headless mode
// (`agy -p ... --output-format stream-json`), in a background runner.
// Headless runs never stop to ask for approval: read-only tasks use plan mode,
// tasks allowed to edit use auto mode (commands run in Antigravity's sandbox).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { which } from './paths.js';
import { hub } from './hub.js';
import { jobDir, workDir, delegatedEnv, runJsonl, tail, beginChanges, finishChanges } from './runner.js';

const execFileP = promisify(execFile);
const NAMES = { codex: 'Codex', user: 'the user' };

export const AGY_INSTALL = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export function agyBin() {
  return process.env.CXAG_AGY_BIN || which('agy') || path.join(process.env.HOME || os.homedir(), '.local', 'bin', 'agy');
}

export const agyInstalled = () => fs.existsSync(agyBin());

export async function agyVersion() {
  try {
    const { stdout } = await execFileP(agyBin(), ['--version'], { timeout: 8000 });
    return stdout.trim().split('\n')[0];
  } catch { return null; }
}

export function notInstalledMessage() {
  return `The Antigravity CLI (agy) is not installed. Install it with:\n  ${AGY_INSTALL}\nthen run \`agy\` once in a terminal to sign in.`;
}

function frame(task) {
  const from = NAMES[task.from_agent] || task.from_agent;
  return [
    `[cxag task ${task.id}] This task was handed to you by ${from} through the cxag bridge.`,
    // In plan mode, headless agy auto-denies terminal commands, and a denial ends the turn.
    task.options.allow_edits ? '' : [
      'This is a read-only task. Read the project with your file tools (view_file, list_dir, grep_search, find_by_name).',
      'Do not run terminal commands and do not edit files: both are blocked here, and trying ends your turn without an answer.',
    ].join('\n'),
    '',
    task.prompt,
    '',
    '---',
    `Your final message is returned to ${from} automatically as the task result, so make it a complete,`,
    'self-contained report: what you found or did, which files you changed, and anything left open.',
  ].join('\n');
}

/** Build the agy argv for a task. Exported for tests. */
export function buildAgyArgs(task) {
  const opts = task.options || {};
  const prompt = opts.session_id ? task.prompt : frame(task);
  const args = ['-p', prompt, '--output-format', 'stream-json', '--mode', opts.allow_edits ? 'auto' : 'plan'];
  if (opts.model) args.push('--model', opts.model);
  if (opts.effort) args.push('--effort', opts.effort);
  if (opts.session_id) args.push('--conversation', opts.session_id);
  return args;
}

// Real agy 1.5 output: {"event":"init","conversation_id":…,"init":{…}},
// {"event":"step_update","step_update":{state, step_type, text_delta, …}},
// {"event":"result","result":{conversation_id, status, response, error, usage}}.
// Flat payloads are accepted too, in case the format changes.
const kindOf = (ev) => ev.event || ev.type;
const payload = (ev) => (ev[kindOf(ev)] && typeof ev[kindOf(ev)] === 'object' ? ev[kindOf(ev)] : ev);

/** Runs inside the detached runner process: execute agy and record the outcome. */
export async function runAgyTask(taskId) {
  const h = hub();
  const task = h.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const dir = jobDir(taskId);
  let final = null;
  let streamed = '';
  let steps = 0;
  let haveId = Boolean(task.external_id);
  const tracker = beginChanges(task);

  const { code, stderr, spawnError } = await runJsonl(agyBin(), buildAgyArgs(task), {
    cwd: workDir(task),
    env: delegatedEnv(),
    eventsFile: path.join(dir, 'events.jsonl'),
    onSpawn: (pid) => h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, mode: task.options.allow_edits ? 'auto' : 'plan', model: task.options.model || 'default', bin: agyBin() } }),
    onEvent: (ev) => {
      const body = payload(ev);
      const id = ev.conversation_id || body.conversation_id;
      if (id && !haveId) { haveId = true; h.updateTask(taskId, { external_id: id }); }
      if (kindOf(ev) === 'result') { final = body; return; }
      if (kindOf(ev) === 'step_update') {
        if (body.step_type === 'agent_response' && body.text_delta) streamed += body.text_delta;
        if (body.state === 'DONE') {
          steps += 1;
          if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } });
        }
      }
    },
  });

  if (h.getTask(taskId).status === 'cancelled') return;
  // Headless mode soft-denies actions its policy does not allow and notes them on stderr.
  const notices = stderr.split('\n').filter((l) => /denied|not allowed|permission/i.test(l)).slice(-10).join('\n');
  const response = (final?.response ?? streamed).trim();
  const ok = code === 0 && !spawnError && (!final || final.status === 'SUCCESS');
  const changes = finishChanges(task, tracker);
  if (ok) {
    h.updateTask(taskId, {
      status: 'done',
      result: (response || '(Antigravity finished without a final message.)') + (notices ? `\n\n[Antigravity blocked some actions under its ${task.options.allow_edits ? 'auto' : 'plan (read-only)'} policy:]\n${notices}` : '') + changes,
      meta: { steps, exit_code: code, usage: final?.usage },
    });
  } else {
    const err = spawnError ? `Could not start agy (${agyBin()}): ${spawnError}` : final?.error || (final?.status && `agy finished with status ${final.status}`);
    const authHint = /auth/i.test(stderr + (final?.error || '')) ? '\n\nRun `agy` once in a terminal to sign in.' : '';
    h.updateTask(taskId, {
      status: 'failed',
      result: (response || '') + changes || null,
      error: ([err, stderr.trim() && `stderr:\n${tail(stderr)}`].filter(Boolean).join('\n\n') || `agy exited with code ${code}`) + authHint,
      meta: { steps, exit_code: code },
    });
  }
}
