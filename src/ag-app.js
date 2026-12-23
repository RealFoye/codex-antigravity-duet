// Antigravity side, through the Antigravity app itself: the conversation runs in the
// app, inside the app project of the task's folder, so the user can open it there,
// watch it and continue it. This uses the local server the running app exposes to
// its own clients (address and token in ~/.gemini/antigravity/daemon/*.json). It is
// not a published API, so every failure here falls back to the agy CLI.
//
// No one is watching a delegated run, so nothing may wait for a click: tasks that
// may edit use Antigravity's "Auto" permission preset (its own policy approves safe
// actions) and any approval request that still comes up is declined, like headless
// agy does. Read-only tasks use "Request review", so every command asks first; duet
// approves only commands that clearly just read (ls, grep, git log …) and declines
// the rest. (The app's agent has no list/search tools; it uses commands for that.)
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { paths, ensureDir, pathInside } from './paths.js';
import { fromAntigravity, addUsage } from './usage.js';

const SERVICE = 'exa.language_server_pb.LanguageServerService';
const SKIP_PROJECTS = new Set(['default-cli-project', 'outside-of-project']);
export const PRESET = { edit: 'AGENT_PERMISSION_PRESET_AUTO', readOnly: 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW' };

const daemonDir = () => process.env.DUET_AG_DAEMON_DIR || paths.agDaemonDir;
const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = pathInside;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };

/** The running Antigravity app's local server ({url, csrf, pid, version}), or null. Sync and cheap. */
export function findApp() {
  const dir = daemonDir();
  let best = null;
  let files = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith('.json')); } catch { return null; }
  for (const f of files) {
    try {
      const file = path.join(dir, f);
      const d = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (!d.httpPort || !d.csrfToken || !alive(d.pid)) continue;
      const mtime = fs.statSync(file).mtimeMs;
      if (!best || mtime > best.mtime) best = { url: `http://127.0.0.1:${d.httpPort}`, csrf: d.csrfToken, pid: d.pid, version: d.lsVersion || null, mtime };
    } catch { /* not ours or half-written */ }
  }
  return best;
}

export async function rpc(app, method, body = {}, { timeoutMs = 30000 } = {}) {
  let res;
  try {
    res = await fetch(`${app.url}/${SERVICE}/${method}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Connect-Protocol-Version': '1', 'x-codeium-csrf-token': app.csrf },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (e) {
    const err = new Error(`Antigravity app ${method}: ${e.name === 'TimeoutError' ? `no answer after ${timeoutMs / 1000}s` : e.message}`);
    err.timeout = e.name === 'TimeoutError';
    throw err;
  }
  const text = await res.text();
  if (!res.ok) {
    let msg = text.slice(0, 300);
    try { msg = JSON.parse(text).message || msg; } catch { /* not JSON */ }
    throw new Error(`Antigravity app ${method}: ${msg}`);
  }
  return text ? JSON.parse(text) : {};
}

/** findApp(), confirmed by a cheap call. */
export async function appAvailable() {
  const app = findApp();
  if (!app) return null;
  try { await rpc(app, 'ListProjects', {}, { timeoutMs: 4000 }); return app; } catch { return null; }
}

// ---- projects -------------------------------------------------------------------

/** The user's Antigravity projects with their folders (from ~/.gemini/config/projects). */
export function agProjects() {
  let files = [];
  try { files = fs.readdirSync(paths.agProjectsDir).filter((f) => f.endsWith('.json')); } catch { return []; }
  const out = [];
  for (const f of files) {
    try {
      const p = JSON.parse(fs.readFileSync(path.join(paths.agProjectsDir, f), 'utf8'));
      if (!p.id || SKIP_PROJECTS.has(p.id) || p.archived || p.sidecar) continue;
      const roots = (p.projectResources?.resources || []).map((r) => r.folderUri).filter((u) => u?.startsWith('file:'))
        .map((u) => realpath(fileURLToPath(u)));
      if (roots.length) out.push({ id: p.id, name: p.name || p.id, roots });
    } catch { /* skip unreadable */ }
  }
  return out;
}

/** The project whose folder holds `folder` (the deepest one), or null. */
export function findAgProject(folder) {
  const dir = realpath(folder);
  let best = null;
  for (const p of agProjects()) {
    for (const root of p.roots) {
      if (inside(dir, root) && (!best || root.length > best.root.length)) best = { id: p.id, name: p.name, root };
    }
  }
  return best;
}

/** Find the app project for `folder`, or create one named after the folder. */
export async function ensureAgProject(app, folder) {
  const found = findAgProject(folder);
  if (found) return { ...found, created: false };
  const dir = realpath(folder);
  const project = { id: crypto.randomUUID(), name: path.basename(dir), projectResources: { resources: [{ folderUri: pathToFileURL(dir).href }] } };
  await rpc(app, 'CreateProject', { project });
  return { id: project.id, name: project.name, root: dir, created: true };
}

// ---- models -----------------------------------------------------------------------

const EFFORT_LABEL = { low: 'Low', medium: 'Medium', high: 'High', xhigh: 'XHigh', max: 'Max' };
const baseOf = (label) => label.replace(/\s*\([^)]*\)\s*$/, '');
export const slugOfLabel = (label) => label.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

/** The app's models [{label, model}] plus its default; also cached for the model picker. */
export async function appModels(app) {
  const r = await rpc(app, 'GetCascadeModelConfigData', {});
  // quotaInfo: {remainingFraction 0..1, resetTime}. The app leaves remainingFraction out when it is 0.
  const models = (r.clientModelConfigs || []).filter((c) => c.label && c.modelOrAlias?.model && !c.disabled)
    .map((c) => ({
      label: c.label,
      model: c.modelOrAlias.model,
      quota: c.quotaInfo ? { remaining: Number(c.quotaInfo.remainingFraction ?? 0), resetsAt: c.quotaInfo.resetTime ? Date.parse(c.quotaInfo.resetTime) : null } : null,
    }));
  const def = r.defaultOverrideModelConfig?.modelOrAlias?.model || null;
  try {
    ensureDir(paths.duetHome);
    fs.writeFileSync(path.join(paths.duetHome, 'ag-app-models.json'), JSON.stringify({ at: Date.now(), models, default: def }));
  } catch { /* cache only */ }
  return { models, default: def };
}

/** The quota of one app model: {label, remaining (0..1), resetsAt (ms)}, or null if the app does not say. */
export function quotaOf(catalog, modelId) {
  const m = catalog?.models.find((x) => x.model === modelId);
  return m?.quota ? { label: m.label, ...m.quota } : null;
}

const baseLabel = (label) => label.replace(/\s*\([^)]*\)\s*$/, '');
const pctLeft = (q) => `${Math.round(q.remaining * 100)}% left`;

/** Short summary of the app's quotas, per model family (the lowest of its variants). */
export function describeAgQuota(catalog, chosenId) {
  if (!catalog?.models.some((m) => m.quota)) return null;
  const fam = new Map();
  for (const m of catalog.models.filter((x) => x.quota)) {
    const b = baseLabel(m.label);
    const cur = fam.get(b);
    if (!cur || m.quota.remaining < cur.remaining) fam.set(b, { ...m.quota });
  }
  const at = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
  const chosen = quotaOf(catalog, chosenId);
  const parts = [...fam].map(([b, q]) => `${b} ${q.remaining > 0 ? pctLeft(q) : 'used up'}${q.resetsAt ? ` (resets ${at(q.resetsAt)})` : ''}`);
  return `${chosen ? `chosen model ${chosen.label}: ${chosen.remaining > 0 ? pctLeft(chosen) : 'used up'}; ` : ''}${parts.join(', ')}`;
}

/** Models that still have quota, most left first. */
export const modelsWithQuota = (catalog) => (catalog?.models || []).filter((m) => m.quota && m.quota.remaining > 0).sort((a, b) => b.quota.remaining - a.quota.remaining);

/**
 * The app's model id for a model the user picked by its agy slug (e.g. gemini-4-neon-high),
 * applying a thinking level by choosing that variant (e.g. "Gemini 4 Neon (Low)").
 * `names` maps agy slugs to display names, which are the app's labels.
 * Returns {model, label, note}; model null means "the app's default".
 */
export function resolveAppModel({ models, default: def }, { slug, effort }, names = {}) {
  let picked = null;
  if (slug) {
    const label = names[slug];
    picked = models.find((m) => (label && m.label === label) || slugOfLabel(m.label) === slug);
    if (!picked) return { model: null, label: null, note: `the Antigravity app has no model "${slug}", so its default was used` };
  }
  if (effort) {
    const base = baseOf((picked || models.find((m) => m.model === def) || {}).label || '');
    const variant = base && models.find((m) => m.label === `${base} (${EFFORT_LABEL[effort] || effort})`);
    if (variant) picked = variant;
    else return { model: picked?.model || null, label: picked?.label || null, note: `the Antigravity app has no "${effort}" thinking variant${base ? ` of ${base}` : ''}` };
  }
  return { model: picked?.model || null, label: picked?.label || null, note: null };
}

// ---- running a conversation -------------------------------------------------------------

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const STEP_WAITING = 'CORTEX_STEP_STATUS_WAITING';

/** The command an approval request is about, if it is about running one. */
export function requestedCommand(step) {
  const ri = step.requestedInteraction || {};
  if (ri.permission?.resource?.action === 'command') return ri.permission.resource.target || '';
  if (ri.runCommand || step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND') return step.runCommand?.proposedCommandLine || ri.runCommand?.proposedCommandLine || '';
  return null;
}

/** The reply to an approval request. Only a command can be approved; everything else is declined. */
function answerFor(step, trajectoryId, index, approve, reason) {
  const ri = step.requestedInteraction || {};
  const base = { trajectoryId, stepIndex: index };
  if (ri.runCommand || (!ri.permission && step.type === 'CORTEX_STEP_TYPE_RUN_COMMAND')) {
    const line = requestedCommand(step);
    return { ...base, runCommand: approve ? { confirm: true, proposedCommandLine: line, submittedCommandLine: line } : { confirm: false, proposedCommandLine: line } };
  }
  if (ri.permission || !Object.keys(ri).length) {
    return { ...base, permission: approve ? { allow: true, scope: 'PERMISSION_SCOPE_ONCE' } : { allow: false, userDenyInstruction: reason } };
  }
  if (ri.filePermission) return { ...base, filePermission: { allow: false, absolutePathUri: ri.filePermission.absolutePathUri || '' } };
  if (ri.askQuestion) return { ...base, askQuestion: { cancelled: true } };
  if (ri.approvalInteraction) return { ...base, approvalInteraction: { confirm: false } };
  return { ...base, timedOut: true };
}

/**
 * Is this step a call to one of duet's own tools (the duet MCP server in the app is
 * named duet_bridge)? Seen in the app as a call_mcp_tool step, or a request to allow one.
 */
export function isDuetCall(step) {
  const r = step.requestedInteraction?.permission?.resource;
  if (r?.action === 'mcp' && /^duet/.test(r.target || '')) return true;
  if (/^duet/.test(step.generic?.args?.ServerName || '')) return true;
  const tc = step.metadata?.toolCall;
  if (tc?.name === 'call_mcp_tool') {
    try { return /^duet/.test(JSON.parse(tc.argumentsJson || '{}').ServerName || ''); } catch { return false; }
  }
  return false;
}

const LIVE = /GENERATING|QUEUED|PENDING|RUNNING|WAITING/;

/**
 * Which of these app conversations (started by duet) is calling a duet tool right now, if
 * any: that is where a duet call that arrives now comes from. Unknown → null (allowed).
 */
export async function conversationCallingDuet(cascadeIds) {
  const app = findApp();
  if (!app) return null;
  for (const cascadeId of cascadeIds) {
    try {
      const { steps = [] } = await rpc(app, 'GetCascadeTrajectorySteps', { cascadeId }, { timeoutMs: 5000 });
      if (steps.some((s) => LIVE.test(s.status || '') && isDuetCall(s))) return cascadeId;
    } catch { /* cannot tell */ }
  }
  return null;
}

const NO_DUET_REASON = 'Declined automatically: this conversation was itself handed a task through duet, so it cannot use the duet tools (this prevents loops between the two agents). Do the work yourself and put everything in your final answer.';

function describeRequest(step) {
  const r = step.requestedInteraction?.permission?.resource;
  if (r) return `${r.action || 'action'}: ${r.target || ''}`.trim();
  if (step.runCommand?.proposedCommandLine) return `command: ${step.runCommand.proposedCommandLine}`;
  const kind = Object.keys(step.requestedInteraction || {})[0];
  return kind ? `${kind}` : step.type?.replace('CORTEX_STEP_TYPE_', '').toLowerCase() || 'action';
}

/** Whether the app still has this conversation (the user may have deleted it). */
export async function conversationExists(app, cascadeId) {
  try { return ((await rpc(app, 'GetCascadeTrajectorySteps', { cascadeId }, { timeoutMs: 60000 })).steps || []).length > 0; } catch { return false; }
}

/** The text of the conversation's last answer among `steps`, and the last error if any. */
export function outcomeOf(steps) {
  let response = '';
  let error = '';
  for (const s of steps) {
    const pr = s.plannerResponse;
    const text = pr?.modifiedResponse || pr?.response;
    if (text) { response = text; error = ''; }
    const e = s.error?.shortError || s.error?.userErrorMessage || s.errorMessage?.error?.shortError;
    if (s.status === 'CORTEX_STEP_STATUS_ERROR' && e && s.type !== 'CORTEX_STEP_TYPE_RUN_COMMAND' && s.type !== 'CORTEX_STEP_TYPE_GENERIC') error = e;
  }
  return { response, error };
}

/**
 * Start (or continue) a conversation in the app and wait until it is done, answering
 * approval requests: approve(command) decides for commands (default: decline all),
 * everything else is declined. Calls hooks.onStarted({cascadeId, project}) as soon as
 * the conversation exists and hooks.onProgress(steps) now and then.
 * Returns {cascadeId, project, response, error, ended, usage, declined, approved, steps};
 * `ended` is why the run stopped, when there is no answer.
 */
export async function runInApp(app, { cascadeId, folder, workspace, text, title, allowEdits, model, approve = () => false, hooks = {} }) {
  let project = null;
  const isNew = !cascadeId;
  if (isNew) {
    project = folder ? await ensureAgProject(app, folder) : null;
    const r = await rpc(app, 'StartCascade', {
      source: 'CORTEX_TRAJECTORY_SOURCE_CASCADE_CLIENT',
      workspaceUris: [pathToFileURL(realpath(workspace)).href],
      ...(project ? { projectEnvConfig: { projectId: project.id } } : {}),
    });
    cascadeId = r.cascadeId;
    if (!cascadeId) throw new Error('Antigravity app StartCascade returned no conversation id');
  }
  hooks.onStarted?.({ cascadeId, project });
  await rpc(app, 'UpdateConversationAnnotations', {
    cascadeId,
    annotations: { permissionPreset: allowEdits ? PRESET.edit : PRESET.readOnly, ...(isNew && title ? { title } : {}), ...(project ? { projectId: project.id } : {}) },
    mergeAnnotations: true,
  });
  const before = isNew ? 0 : ((await rpc(app, 'GetCascadeTrajectorySteps', { cascadeId }, { timeoutMs: 60000 })).steps || []).length;
  await rpc(app, 'SendUserCascadeMessage', {
    cascadeId,
    items: [{ text }],
    ...(model ? { cascadeConfig: { plannerConfig: { requestedModel: { model } } } } : {}),
  }, { timeoutMs: 120000 });

  const reason = allowEdits
    ? 'Declined automatically: this task was delegated through duet and nobody is watching to approve it. Find another way, or say in your final report what needs approval.'
    : 'Declined automatically: this is a read-only task delegated through duet, and this command could change something. Only commands that just read (ls, cat, grep, find, git log/diff/show …) are allowed; put anything you would change in your final report.';
  const steps = [];
  const declined = [];
  const approved = [];
  const answered = new Set();
  let trajectoryId = null;
  let scanFrom = before;

  // Read new steps, and decline any approval request among them. Returns how many it declined.
  let seen = 0;
  const scan = async () => {
    const r = await rpc(app, 'GetCascadeTrajectorySteps', { cascadeId, stepOffset: scanFrom }, { timeoutMs: 60000 });
    (r.steps || []).forEach((s, i) => { steps[scanFrom - before + i] = s; });
    for (; seen < steps.length; seen++) if (steps[seen]) hooks.onStep?.(steps[seen]); // each new step, once
    let n = 0;
    for (let i = scanFrom - before; i < steps.length; i++) {
      const s = steps[i];
      const index = before + i;
      if (s?.status !== STEP_WAITING || answered.has(index)) continue;
      if (!trajectoryId) trajectoryId = (await rpc(app, 'GetCascadeTrajectory', { cascadeId }, { timeoutMs: 60000 })).trajectory?.trajectoryId || '';
      const command = requestedCommand(s);
      const yes = command !== null && approve(command);
      await rpc(app, 'HandleCascadeUserInteraction', { cascadeId, interaction: answerFor(s, trajectoryId, index, yes, isDuetCall(s) ? NO_DUET_REASON : reason) });
      answered.add(index);
      (yes ? approved : declined).push(describeRequest(s));
      n += 1;
    }
    // Next time, start at the first step that may still change.
    let k = steps.findIndex((s) => !s || LIVE.test(s.status || ''));
    scanFrom = before + (k < 0 ? Math.max(0, steps.length - 1) : k);
    hooks.onProgress?.(steps.length);
    return n;
  };

  for (let round = 0; round < 200; round++) {
    let idle = false;
    let idleError = null;
    (async () => {
      for (;;) {
        try {
          await rpc(app, 'WaitForConversationFullyIdle', { conversationId: cascadeId, inactivityTimeoutSeconds: 3600, stabilizationDurationSeconds: 2 }, { timeoutMs: 240000 });
          break;
        } catch (e) { if (!e.timeout) { idleError = e; break; } }
      }
      idle = true;
    })();
    while (!idle) {
      await sleep(2000);
      try { await scan(); } catch { /* transient; the idle wait decides */ }
    }
    if (idleError) throw idleError;
    if (await scan()) continue; // it was waiting on us; it carries on after the decline
    const { response } = outcomeOf(steps);
    if (response || round > 2) break;
    await sleep(1500); // idle before the run picked up the message; look again
  }
  const { response, error } = outcomeOf(steps);
  // No answer: find out why the run ended (e.g. someone pressed stop in the app).
  let ended = null;
  if (!response) {
    try { ended = (await rpc(app, 'GetCascadeTrajectory', { cascadeId }, { timeoutMs: 10000 })).trajectory?.executorMetadatas?.at(-1)?.terminationReason || null; } catch { /* unknown */ }
  }
  // Tokens used by this run, as the app reports them on each model step.
  const usage = steps.reduce((sum, st) => addUsage(sum, st?.metadata?.modelUsage ? fromAntigravity(st.metadata.modelUsage) : null), null);
  return { cascadeId, project, response, error, ended, usage, declined, approved, steps: steps.length };
}

export async function cancelInApp(app, cascadeId) {
  await rpc(app, 'CancelCascadeInvocation', { cascadeId }, { timeoutMs: 5000 });
}
