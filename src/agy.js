// Antigravity side, in a background runner. By default the task runs in the
// Antigravity app (see ag-app.js), so the conversation appears in the app under the
// project of the task's folder. If the app is not running, or its local server does
// not work, it runs with the official Antigravity CLI in headless mode instead
// (`agy -p ... --output-format stream-json`); those conversations are not shown in the app.
// Neither way stops to ask for approval.
import fs from 'node:fs';
import path from 'node:path';
import { which, home, paths, IS_WIN, execCmd, stopProcessTree } from './paths.js';
import { hub } from './hub.js';
import { jobDir, workDir, delegatedEnv, runJsonl, tail, beginChanges, finishChanges, watchdog, stoppedError, questionNote, workerRules, promptText, startOver } from './runner.js';
import { fromAntigravity, when } from './usage.js';
import { checkTask } from './check.js';
import { appAvailable, appModels, resolveAppModel, runInApp, cancelInApp, conversationExists, quotaOf } from './ag-app.js';
import { isReadOnlyCommand } from './readonly-cmd.js';
import { antigravityClaudeAllowed, isClaudeModelName, assertAntigravityModelAllowed } from './claude-policy.js';
import { PRETTY as NAMES } from './agents.js';

export const AGY_INSTALL = 'curl -fsSL https://antigravity.google/cli/install.sh | bash';

export function agyBin() {
  return process.env.DUET_AGY_BIN || which('agy') || path.join(home(), '.local', 'bin', IS_WIN ? 'agy.exe' : 'agy');
}

export const agyInstalled = () => fs.existsSync(agyBin());

export async function agyVersion() {
  try {
    const { stdout } = await execCmd(agyBin(), ['--version'], { timeout: 8000 });
    return stdout.trim().split('\n')[0];
  } catch { return null; }
}

export function notInstalledMessage() {
  return `The Antigravity app is not running and the Antigravity CLI (agy) is not installed. Open the Antigravity app, or install the CLI with:\n  ${AGY_INSTALL}\nthen run \`agy\` once in a terminal to sign in.`;
}

function frame(task, { app = false } = {}) {
  const from = NAMES[task.from_agent] || task.from_agent;
  const readOnly = app
    ? [
      'This is a read-only task. Read the project with read_file and with commands that only read (ls, cat, grep, find, git log/diff/show).',
      'Do not edit files. Commands that could change anything are declined automatically.',
    ]
    : [
      // In plan mode, headless agy auto-denies terminal commands, and a denial ends the turn.
      'This is a read-only task. Read the project with your file tools (view_file, list_dir, grep_search, find_by_name).',
      'Do not run terminal commands and do not edit files: both are blocked here, and trying ends your turn without an answer.',
    ];
  return [
    `[duet task ${task.id}] This task was handed to you by ${from} through the duet bridge.`,
    task.options.allow_edits ? '' : readOnly.join('\n'),
    // In the app, this conversation can see the duet tools too; handing the work on would only go in circles.
    app ? 'Do the work yourself: do not hand this task, or parts of it, to Codex through the duet tools.' : '',
    '',
    promptText(task),
    '',
    '---',
    `Your final message is returned to ${from} automatically as the task result, so make it a complete,`,
    'self-contained report: what you found or did, which files you changed, and anything left open.',
    'If the task lists acceptance criteria, say for each one whether it is met.',
    task.options.check ? `When you finish, duet runs \`${task.options.check}\` to check the work; make sure it passes.` : '',
    ...workerRules(task),
  ].filter((l, i, a) => l !== '' || a[i - 1] !== '').join('\n').trim();
}

/** Build the agy argv for a task. Exported for tests. */
export function buildAgyArgs(task) {
  const opts = task.options || {};
  const prompt = opts.session_id && !task.meta?.reuses ? task.prompt : frame(task);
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

/** Runs inside the detached runner process: in the Antigravity app if it is running, else with agy. */
export async function runAgyTask(taskId) {
  const h = hub();
  const task = h.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const wanted = task.options.backend || process.env.DUET_AG_BACKEND || 'auto';
  if (wanted !== 'cli') {
    const app = await appAvailable();
    if (app) {
      try {
        return await runAgyAppTask(task, app);
      } catch (e) {
        // Fall back to agy only if nothing started in the app yet.
        const now = h.getTask(taskId);
        if (now.status === 'cancelled') return;
        if (wanted === 'app' || now.external_id || !agyInstalled()) {
          h.updateTask(taskId, { status: 'failed', error: `The Antigravity app could not run this task: ${e.message}` });
          return;
        }
        h.updateTask(taskId, { meta: { app_error: e.message } });
      }
    } else if (wanted === 'app') {
      h.updateTask(taskId, { status: 'failed', error: 'This conversation lives in the Antigravity app, which is not running. Open the Antigravity app and try again.' });
      return;
    }
  }
  if (!agyInstalled()) {
    h.updateTask(taskId, { status: 'failed', error: notInstalledMessage() });
    return;
  }
  return runAgyCliTask(h.getTask(taskId));
}

/** Short names for agy model slugs, which are the app's labels (e.g. "Gemini 4 Neon (High)"). */
function agyNames() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(paths.duetHome, 'agy-models.json'), 'utf8'));
    return Object.fromEntries((c.models || []).map((m) => [m.slug, m.name]));
  } catch { return {}; }
}

async function runAgyAppTask(task, app) {
  const h = hub();
  const taskId = task.id;
  const opts = task.options;
  const workspace = workDir(task);
  // Read-only tasks are tracked too: the app cannot stop file edits, so duet reports any.
  const tracker = beginChanges(task, { always: true });
  // Always name a model: the app refuses to start a conversation without one
  // ("plan model not specified"), so "default" means the app's default model.
  let model = null;
  let note = null;
  let catalog = null;
  try { catalog = await appModels(app); } catch { /* the conversation may still know its model */ }
  if (catalog) {
    const r = resolveAppModel(catalog, { slug: opts.model, effort: opts.effort }, agyNames());
    model = r.model || catalog.default || catalog.models[0]?.model || null;
    note = r.note;
    if (!antigravityClaudeAllowed()) {
      const pickedEntry = catalog.models.find((m) => m.model === model);
      if (isClaudeModelName(opts.model) || isClaudeModelName(pickedEntry?.label) || isClaudeModelName(model)) {
        const nonClaude = catalog.models.find((m) => !isClaudeModelName(m.label) && !isClaudeModelName(m.model));
        if (!opts.model && nonClaude) {
          model = nonClaude.model;
        } else {
          assertAntigravityModelAllowed(opts.model || pickedEntry?.label || model);
        }
      }
    }
  } else if (opts.model) {
    assertAntigravityModelAllowed(opts.model);
  }
  h.updateTask(taskId, { meta: { runner_pid: process.pid, backend: 'app', model: opts.model || 'default', ...(note ? { model_note: note } : {}) } });

  let cascadeId = opts.session_id || null;
  if (task.meta.reuses && !await conversationExists(app, cascadeId)) {
    task = startOver(task);
    cascadeId = null;
  }
  // Stop a conversation that runs too long, goes quiet, or repeats the same command over and over.
  const watch = watchdog(task, () => { if (cascadeId) cancelInApp(app, cascadeId).catch(() => {}); });
  const onTerm = async () => {
    if (cascadeId) { try { await cancelInApp(app, cascadeId); } catch { /* best effort */ } }
    process.exit(0);
  };
  process.once('SIGTERM', onTerm);
  let out;
  try {
    out = await runInApp(app, {
      cascadeId,
      folder: task.cwd,
      workspace,
      text: cascadeId && !task.meta.reuses ? task.prompt : frame(task, { app: true }),
      title: `[${task.from_agent === 'user' ? 'duet' : NAMES[task.from_agent] || task.from_agent}] ${task.title}`.slice(0, 120),
      allowEdits: Boolean(opts.allow_edits),
      model,
      approve: opts.allow_edits ? () => false : isReadOnlyCommand,
      hooks: {
        onStarted: ({ cascadeId: id, project }) => {
          cascadeId = id;
          h.updateTask(taskId, { external_id: id, ...(project ? { meta: { ag_project: project } } : {}) });
        },
        onProgress: (steps) => { if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } }); },
        onStep: (st) => {
          watch.touch();
          const call = st.runCommand?.commandLine || st.runCommand?.proposedCommandLine
            || (st.metadata?.toolCall ? `${st.metadata.toolCall.name} ${st.metadata.toolCall.argumentsJson || ''}` : null);
          if (call) watch.command(call);
        },
      },
    });
  } finally {
    watch.done();
    process.removeListener('SIGTERM', onTerm);
  }

  if (h.getTask(taskId).status === 'cancelled') return;
  const changes = finishChanges(task, tracker);
  const blocked = out.declined.length
    ? `\n\n[duet declined ${out.declined.length} approval request(s) in the Antigravity app, because nobody is watching this ${opts.allow_edits ? '' : 'read-only '}task:]\n${out.declined.slice(-10).map((d) => `  ${d}`).join('\n')}`
    : '';
  const extra = note ? `\n\n[duet: ${note}.]` : '';
  if (watch.stopped) {
    h.updateTask(taskId, { status: 'failed', result: ((out.response || '').trim() + blocked + changes).trim() || null, error: stoppedError('Antigravity', watch.stopped), meta: { steps: out.steps, usage: out.usage, stopped: watch.stopped.reason } });
    return;
  }
  if (out.response) {
    const check = await checkTask(task, workspace);
    h.updateTask(taskId, { status: 'done', result: out.response.trim() + questionNote(out.response) + blocked + extra + changes + check.text, meta: { steps: out.steps, usage: out.usage, ...(check.meta ? { check: check.meta } : {}) } });
  } else {
    // A model whose quota ran out mid-task: say so, with what the user can do.
    let quotaNote = null;
    try {
      const q = quotaOf(await appModels(app), model || catalog?.default);
      if (q && q.remaining <= 0) quotaNote = `Antigravity's quota for ${q.label} ran out${q.resetsAt ? `; it resets at ${when(q.resetsAt)}` : ''}. Tell the user and ask: another model that still has quota (task_followup with model), a fallback model for next time (set_antigravity_model with fallback), or continue after the reset (task_followup with resume_after_reset: true and their words as user_approval).`;
    } catch { /* can't tell */ }
    h.updateTask(taskId, {
      status: 'failed',
      result: (blocked + changes).trim() || null,
      meta: { steps: out.steps, usage: out.usage, ...(quotaNote ? { quota_exhausted: true } : {}) },
      error: [quotaNote, out.error].filter(Boolean).join('\n\n') || (/USER_CANCEL/.test(out.ended || '')
        ? 'The conversation was stopped in the Antigravity app (someone pressed stop there) before it answered. Its work so far is in the app; send a task_followup to let it carry on.'
        : 'The Antigravity app finished without an answer. Open the conversation in the app to see what happened.'),
    });
  }
}

/** With the agy CLI, headless: read-only tasks in plan mode, edit tasks in auto mode. */
async function runAgyCliTask(task) {
  assertAntigravityModelAllowed(task.options?.model);
  const h = hub();
  const taskId = task.id;
  const dir = jobDir(taskId);
  let final = null;
  let streamed = '';
  let steps = 0;
  let haveId = Boolean(task.external_id);
  const tracker = beginChanges(task);
  let childPid = null;
  const watch = watchdog(task, () => stopProcessTree(childPid, { forceAfterMs: 0 }));

  const { code, stderr, spawnError } = await runJsonl(agyBin(), buildAgyArgs(task), {
    cwd: workDir(task),
    env: delegatedEnv(task),
    eventsFile: path.join(dir, 'events.jsonl'),
    onSpawn: (pid) => { childPid = pid; h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, backend: 'cli', mode: task.options.allow_edits ? 'auto' : 'plan', model: task.options.model || 'default', bin: agyBin() } }); },
    onEvent: (ev) => {
      watch.touch();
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

  watch.done();
  if (h.getTask(taskId).status === 'cancelled') return;
  // Headless mode soft-denies actions its policy does not allow and notes them on stderr.
  const notices = stderr.split('\n').filter((l) => /denied|not allowed|permission/i.test(l)).slice(-10).join('\n');
  const response = (final?.response ?? streamed).trim();
  const ok = code === 0 && !spawnError && (!final || final.status === 'SUCCESS');
  const changes = finishChanges(task, tracker);
  const usage = final?.usage ? fromAntigravity(final.usage) : null;
  if (watch.stopped) {
    h.updateTask(taskId, { status: 'failed', result: ((response || '') + changes).trim() || null, error: stoppedError('Antigravity', watch.stopped), meta: { steps, exit_code: code, usage, stopped: watch.stopped.reason } });
    return;
  }
  if (ok) {
    const check = await checkTask(task, workDir(task));
    h.updateTask(taskId, {
      status: 'done',
      result: (response || '(Antigravity finished without a final message.)') + questionNote(response) + (notices ? `\n\n[Antigravity blocked some actions under its ${task.options.allow_edits ? 'auto' : 'plan (read-only)'} policy:]\n${notices}` : '') + changes + check.text,
      meta: { steps, exit_code: code, usage, ...(check.meta ? { check: check.meta } : {}) },
    });
  } else {
    const err = spawnError ? `Could not start agy (${agyBin()}): ${spawnError}` : final?.error || (final?.status && `agy finished with status ${final.status}`);
    const authHint = /auth/i.test(stderr + (final?.error || '')) ? '\n\nRun `agy` once in a terminal to sign in.' : '';
    h.updateTask(taskId, {
      status: 'failed',
      result: (response || '') + changes || null,
      error: ([err, stderr.trim() && `stderr:\n${tail(stderr)}`].filter(Boolean).join('\n\n') || `agy exited with code ${code}`) + authHint,
      meta: { steps, exit_code: code, usage },
    });
  }
}
