// Codex side: run a task with the official `codex exec` CLI in a background runner.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { paths, ensureDir, codexBin } from './paths.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { jobDir, workDir, delegatedEnv, runJsonl, tail, beginChanges, finishChanges } from './runner.js';

const NAMES = { antigravity: 'Antigravity', user: 'the user' };

function frame(task) {
  const from = NAMES[task.from_agent] || task.from_agent;
  return [
    `[cxag task ${task.id}] This task was handed to you by ${from} through the cxag bridge.`,
    task.options.allow_edits ? '' : 'This is a read-only task: do not modify any files.',
    '',
    task.prompt,
    '',
    '---',
    `Your final message is returned to ${from} automatically as the task result, so make it a complete,`,
    'self-contained report: what you found or did, which files you changed, and anything left open.',
  ].join('\n');
}

const CATALOG_TTL_MS = 6 * 3600 * 1000;

/** Models this Codex login may use from the CLI (`codex debug models`), cached for a few hours. */
export function codexCatalog(bin = codexBin()) {
  const cacheFile = path.join(paths.cxagHome, 'codex-models.json');
  try {
    const c = JSON.parse(fs.readFileSync(cacheFile, 'utf8'));
    if (c.bin === bin && Date.now() - c.at < CATALOG_TTL_MS) return c.models;
  } catch { /* no cache yet */ }
  try {
    const out = execFileSync(bin, ['debug', 'models'], { encoding: 'utf8', timeout: 30000, stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 32 * 1024 * 1024 });
    const d = JSON.parse(out);
    const models = (Array.isArray(d) ? d : d.models || []).filter((m) => m.visibility === 'list').map((m) => m.slug).filter(Boolean);
    ensureDir(paths.cxagHome);
    fs.writeFileSync(cacheFile, JSON.stringify({ bin, at: Date.now(), models }));
    return models;
  } catch { return null; }
}

/**
 * The model for a run. The Codex app can offer models the CLI may not use with
 * the same login, so if the configured default is not in the CLI's catalog,
 * fall back to the CLI's first listed model instead of failing.
 */
export function pickModel(task) {
  if (task.options?.model) return task.options.model;
  if (process.env.CXAG_CODEX_MODEL) return process.env.CXAG_CODEX_MODEL;
  const catalog = codexCatalog();
  if (!catalog?.length) return undefined; // can't tell; let codex use its default
  const def = readCodexConfig().data?.model;
  return def && catalog.includes(def) ? undefined : catalog[0];
}

/** Build the codex argv for a task. Exported for tests. */
export function buildCodexArgs(task, lastFile, model = task.options?.model) {
  const opts = task.options || {};
  const sandbox = opts.allow_edits ? 'workspace-write' : 'read-only';
  const common = ['--json', '--skip-git-repo-check', '-o', lastFile];
  if (model) common.push('-m', model);
  // A delegated Codex run must not hand work back through the bridge. Only override
  // when the entry exists; a bare override would be an invalid server entry.
  const cfg = readCodexConfig();
  if (cfg.ok && cfg.data.mcp_servers?.cxag) common.push('-c', 'mcp_servers.cxag.enabled=false');
  if (opts.session_id) {
    return ['exec', 'resume', opts.session_id, ...common, '-c', `sandbox_mode="${sandbox}"`, '-'];
  }
  return ['exec', ...common, '-s', sandbox, '-C', workDir(task), '-'];
}

/** Runs inside the detached runner process: execute codex and record the outcome. */
export async function runCodexTask(taskId) {
  const h = hub();
  const task = h.getTask(taskId);
  if (!task) throw new Error(`No task ${taskId}`);
  const dir = jobDir(taskId);
  const lastFile = path.join(dir, 'last-message.txt');
  const model = pickModel(task);
  const isFollowUp = Boolean(task.options.session_id);
  const tracker = beginChanges(task);

  let lastAgentMessage = '';
  let failure = '';
  let steps = 0;
  const { code, stderr, spawnError } = await runJsonl(codexBin(), buildCodexArgs(task, lastFile, model), {
    cwd: workDir(task),
    env: delegatedEnv(),
    input: isFollowUp ? task.prompt : frame(task),
    eventsFile: path.join(dir, 'events.jsonl'),
    onSpawn: (pid) => h.updateTask(taskId, { meta: { child_pid: pid, runner_pid: process.pid, model: model || 'default', bin: codexBin() } }),
    onEvent: (ev) => {
      if (ev.type === 'thread.started' && ev.thread_id) h.updateTask(taskId, { external_id: ev.thread_id });
      else if (ev.type === 'item.completed') {
        steps += 1;
        if (ev.item?.type === 'agent_message' && ev.item.text) lastAgentMessage = ev.item.text;
        if (steps % 5 === 0) h.updateTask(taskId, { meta: { steps } });
      } else if (ev.type === 'turn.failed') failure = ev.error?.message || 'turn failed';
      else if (ev.type === 'error' && ev.message) failure = ev.message;
    },
  });

  if (h.getTask(taskId).status === 'cancelled') return;
  let result = '';
  try { result = fs.readFileSync(lastFile, 'utf8').trim(); } catch { /* no final message file */ }
  result = result || lastAgentMessage;
  const changes = finishChanges(task, tracker);
  if (code === 0 && !failure) {
    h.updateTask(taskId, { status: 'done', result: (result || '(Codex finished without a final message.)') + changes, meta: { steps, exit_code: code } });
  } else {
    const err = spawnError ? `Could not start codex (${codexBin()}): ${spawnError}` : failure;
    h.updateTask(taskId, {
      status: 'failed',
      result: (result || '') + changes || null,
      error: [err, stderr.trim() && `stderr:\n${tail(stderr)}`].filter(Boolean).join('\n\n') || `codex exited with code ${code}`,
      meta: { steps, exit_code: code },
    });
  }
}
