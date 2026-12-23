// Restricted host MCP server for Claude Cage (`duet cage-mcp --project-dir <DIR>`).
// Runs on the host machine on behalf of Claude Code inside the Cage Linux VM.
//
// Access & security boundaries enforced server-side (never relying on prompt compliance):
// - Every call names the project it is about (`project`). `${PROJECT_DIR}` cannot say it: Cage
//   fills in the project selected in its window, one for all conversations, and does not tell
//   which conversation is calling. The named folder must be an authorized mounted project in
//   Cage, and still the same one as at this server's first call for it and when a task was
//   created (see cage-binding.js) — fail-closed. There is no default project.
// - A named path is compared, as text, with the folders Cage shares before anything on the host is
//   looked at. Any other path gets one and the same refusal, whether or not it exists.
// - Accepts only validated relative subdirectories inside the bound project root
//   (no arbitrary host paths, no `..` traversal, no symlink escape).
// - Shared project-level READS: `task_list`, `project_status`, and `task_wait` are
//   shared across sessions/windows within the same authorized project (matched by
//   project identity + envKey, NOT by sessionId). `task_wait` re-verifies
//   project authorization right before returning results after long waits.
// - Separate MUTATION auth: `task_followup` and `task_cancel` require BOTH current
//   project authorization AND a per-task originator `control_token` (returned only
//   to the creating caller and stored only as a SHA-256 hash — never exposed by
//   `task_list` or `task_wait`, and never relying on a process-shared random ID).
//   Shared viewing does not grant mutation rights.
// - Read-only by default: refuses allow_edits=true, isolate=true, arbitrary check
//   commands, client-submitted user_approval, and resume_after_reset.
// - Server-side anti-recursion: refuses reverse delegation whenever a Duet-delegated
//   Cage Claude task is active in any project (the caller could name another one than its own).
// - Tool names, descriptions and normal results never name Cage or its VM: Cage 0.2.8 refuses to load
//   the whole plugin otherwise (see reservedWord in cage-plugin.js). Errors do, to say where to fix it.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { hub, TERMINAL } from './hub.js';
import { ask, followUp, waitFor, cancel, refresh, describe, MAX_WAIT_SECONDS } from './tasks.js';
import { PRETTY as pretty } from './agents.js';
import { loadState } from './state.js';
import { resolveClaudePolicy } from './claude-policy.js';
import { inspectCage, matchAuthorizedProject, activeCageRuns } from './cage.js';
import { currentProject, folderKey, isRecognizable, projectMismatch } from './cage-binding.js';
import { hostPath, pathInside, samePath } from './paths.js';
import { formatOptions, modelsFor, resolveModel } from './models.js';
import { findApp, appModels } from './ag-app.js';
import { codexInfo, antigravityInfo } from './status.js';

export const CAGE_MCP_VERSION = '0.9.0';
const inside = pathInside;
const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const text = (s) => ({ content: [{ type: 'text', text: s }] });
const fail = (s) => ({ content: [{ type: 'text', text: s }], isError: true });
const safe = (fn) => async (args, extra) => {
  try { return await fn(args, extra); } catch (e) { return fail(e.message); }
};

const hashToken = (token) => crypto.createHash('sha256').update(String(token)).digest('hex');

function tokenMatches(rawToken, expectedHash) {
  if (!rawToken || !expectedHash || typeof rawToken !== 'string' || typeof expectedHash !== 'string') return false;
  const a = Buffer.from(hashToken(rawToken), 'hex');
  const b = Buffer.from(expectedHash, 'hex');
  return a.length === b.length && a.length > 0 && crypto.timingSafeEqual(a, b);
}

/** Validate the startup `--project-dir` argument from Cage's `${PROJECT_DIR}` expansion. */
export function validateBoundProjectDir(rawDir) {
  if (!rawDir || !String(rawDir).trim()) {
    throw new Error('cage-mcp requires --project-dir <absolute host path> (from Cage ${PROJECT_DIR}).');
  }
  const s = String(rawDir).trim();
  if (s.includes('${PROJECT_DIR}') || s.includes('$PROJECT_DIR')) {
    throw new Error('cage-mcp received an unexpanded ${PROJECT_DIR} placeholder. Open an authorized project in Cage before calling duet tools.');
  }
  if (!path.isAbsolute(s)) {
    throw new Error(`cage-mcp --project-dir must be an absolute host directory, got "${s}".`);
  }
  if (!fs.existsSync(s) || !fs.statSync(s).isDirectory()) {
    throw new Error(`Bound project directory does not exist or is not a directory: ${s}`);
  }
  return fs.realpathSync(s);
}

/** A path as text, for comparing without looking at the disk: macOS and Windows ignore case, and macOS may spell accents either way. */
export function pathKey(p, platform = process.platform) {
  const s = p.normalize('NFC');
  return platform === 'win32' || platform === 'darwin' ? s.toLowerCase() : s;
}

/** The folder Cage shares under the path `dir`, spelled as Cage lists it, or null. */
function listedFolder(projects, dir) {
  const all = projects.flatMap((p) => [...p.roots, ...p.relinked]);
  return all.find((r) => r === dir) || all.find((r) => pathKey(r) === pathKey(dir)) || null;
}

/** The folder a call names as its `project`. Text only: whether Cage shares it is checked on every call, before the disk is touched. */
export function namedProjectDir(raw) {
  const s = hostPath(String(raw || '').trim()); // Cage shows C:\Users\x as /c/Users/x
  if (!s || s.includes('\0') || !path.isAbsolute(s)) {
    throw new Error('`project` must be the absolute path of the project folder this conversation is working in.');
  }
  return path.resolve(s);
}

/** Only for a folder that Cage shares: the answers tell what is on the host's disk. */
function assertRealFolder(dir) {
  if (!fs.existsSync(dir) || !fs.statSync(dir).isDirectory()) {
    throw new Error('The bound project directory is no longer available on the host.');
  }
  if (realpath(dir) !== dir) {
    throw new Error('The bound project directory is a link to another folder; refusing stale binding.');
  }
}

/**
 * Resolve a tool's `cwd` parameter relative to `boundRoot`.
 * Rejects absolute paths, `~`, `..` traversal, missing dirs, and symlinks escaping `boundRoot`.
 */
export function resolveScopedCwd(boundRoot, requested) {
  if (requested === undefined || requested === null || String(requested).trim() === '' || String(requested).trim() === '.') {
    return boundRoot;
  }
  const raw = String(requested).trim();
  if (raw.includes('\0')) throw new Error('Invalid cwd: contains null byte.');
  if (path.isAbsolute(raw) || raw.startsWith('/') || raw.startsWith('~') || /^[A-Za-z]:[\\/]/.test(raw)) {
    throw new Error(`Absolute host paths are not allowed from Cage ("${raw}"). Pass a relative subdirectory inside the current project, or omit cwd to use the project root.`);
  }
  const candidate = path.resolve(boundRoot, raw);
  const rel = path.relative(boundRoot, candidate);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path "${raw}" escapes the bound project directory.`);
  }
  const real = followInside(boundRoot, rel, raw);
  if (!fs.statSync(real).isDirectory()) {
    throw new Error(`Path "${raw}" is not a directory.`);
  }
  return real;
}

/**
 * The real path of `rel` in `boundRoot`. Links are followed one step at a time and only as long as
 * they stay inside: a link made in the shared folder can point anywhere on the host, and neither
 * the answer nor the way there may tell what is outside.
 */
function followInside(boundRoot, rel, raw) {
  const parts = (p) => p.split(process.platform === 'win32' ? /[\\/]/ : '/').filter((x) => x && x !== '.');
  const outside = () => new Error(`Path "${raw}" resolves outside the bound project via symlink; access denied.`);
  const todo = parts(rel);
  let at = boundRoot;
  for (let links = 0; todo.length;) {
    const part = todo.shift();
    if (part === '..') {
      if (at === boundRoot) throw outside();
      at = path.dirname(at);
      continue;
    }
    const next = path.join(at, part);
    const st = fs.lstatSync(next, { throwIfNoEntry: false });
    if (!st) throw links ? outside() : new Error(`Subdirectory "${raw}" does not exist inside the bound project.`);
    if (!st.isSymbolicLink()) { at = next; continue; }
    const target = fs.readlinkSync(next);
    if (++links > 40) throw outside();
    if (path.isAbsolute(target)) {
      if (!target.startsWith(boundRoot + path.sep)) throw outside();
      at = boundRoot;
      todo.unshift(...parts(target.slice(boundRoot.length)));
    } else todo.unshift(...parts(target));
  }
  const real = fs.realpathSync(at);
  if (!inside(real, boundRoot)) throw outside();
  return real;
}

/** Validate optional relative `allowed_paths` array (no absolute paths or `..` escapes). */
function validateScopedAllowedPaths(pathsList) {
  if (!pathsList) return undefined;
  if (!Array.isArray(pathsList)) throw new Error('allowed_paths must be an array of relative paths.');
  const out = [];
  for (const p of pathsList) {
    const s = String(p || '').trim();
    if (!s) continue;
    if (path.isAbsolute(s) || s.startsWith('/') || s.startsWith('~') || s.split(/[\\/]/).includes('..')) {
      throw new Error(`allowed_paths entry "${s}" must be a relative path inside the project.`);
    }
    out.push(s);
  }
  return out.length ? out : undefined;
}

/** Reject privileged arguments that a VM client may never self-grant. */
function assertNoPrivilegedArgs(args = {}) {
  if (args.allow_edits === true) {
    throw new Error('Cage host MCP is read-only: allow_edits=true is disabled from the VM. Request file edits from the host side with explicit user authorization.');
  }
  if (args.isolate === true) {
    throw new Error('Isolated writes (isolate=true) and apply/discard require host-side authorization and are disabled from Cage host MCP.');
  }
  if (args.check !== undefined && args.check !== '') {
    throw new Error('Host acceptance check commands (`check`) cannot be submitted from Cage host MCP.');
  }
  if (args.user_approval !== undefined && String(args.user_approval).trim() !== '') {
    throw new Error('`user_approval` cannot be submitted by the VM client; quota or round overrides require explicit user approval on the host.');
  }
  if (args.resume_after_reset === true) {
    throw new Error('`resume_after_reset` cannot be self-authorized from Cage host MCP; ask the user on the host.');
  }
}

/** Verify runtime policy, Cage project authorization, trusted project identity, and anti-recursion. */
function assertCageCallAuthorized(ctx, { checkRecursion = false } = {}) {
  const state = loadState();
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt) {
    throw new Error(`Duet configuration is corrupted; Cage host MCP is paused (${policy.corrupt}).`);
  }
  if (policy.effectiveRuntime !== 'cage') {
    throw new Error(`Cage host MCP is unavailable because duet's Claude runtime is "${policy.effectiveRuntime || 'unset'}" (expected "cage").`);
  }
  if (!state.bridge?.claude) {
    throw new Error('Claude is not enabled in duet bridge.');
  }
  // Re-verify project authorization and identity with Cage on every call (fail closed).
  if (ctx.verifyWithCage) {
    const info = inspectCage({ profile: ctx.profile || policy.cage?.profile || null });
    if (!info.installed || !info.reachable) {
      throw new Error(`Cannot verify project authorization with Cage (${info.error || 'Cage unreachable'}); refusing call (fail-closed).`);
    }
    if (info.accountLocked) {
      throw new Error('Cage workbench is locked; refusing host MCP call until unlocked.');
    }
    const listed = listedFolder(info.projects, ctx.boundRoot);
    const match = listed ? matchAuthorizedProject(info.projects, listed) : null;
    const project = currentProject(info, match);
    // The folder itself must be shared (Cage passes a project folder, never one below it). Otherwise
    // a session of an unshared project could go on inside a parent project.
    if (!listed) {
      const below = info.projects.some((p) => p.roots.some((r) => pathKey(ctx.boundRoot).startsWith(pathKey(r) + path.sep)));
      throw new Error(below
        ? 'The bound folder itself is not or no longer an authorized mounted project in Cage (only a folder above it is). Pass the project folder as `project`, and a folder below it as `cwd`.'
        : 'This folder is not or no longer an authorized mounted project in Cage (it may have been removed or switched). Pass the shared project folder this conversation is working in.');
    }
    ctx.boundRoot = listed;
    assertRealFolder(listed);
    if (!match || !match.mounted) {
      throw new Error('The bound project is no longer an authorized mounted project in Cage (it may have been removed or switched); refusing stale binding.');
    }
    if (match.ambiguous) {
      throw new Error('Ambiguous project binding across multiple open Cage projects; refusing to dispatch to avoid cross-project confusion.');
    }
    if (!isRecognizable(project)) {
      throw new Error('Cage reports no ID for this project, and its disk does not provide a folder identity to recognize it by; refusing ambiguous binding.');
    }
    // A session never moves on to another project at the same path, even before its first call.
    const changed = ctx.binding
      ? (ctx.binding.envKey === info.envKey ? projectMismatch(ctx.binding, project) : 'the Cage environment changed')
      : (ctx.startedIn && project.directory && project.directory.root.key !== ctx.startedIn ? 'the folder was replaced' : null);
    if (changed) {
      throw new Error(`The bound path was rebound to a different Cage project identity (${changed}); restart the project session in Cage.`);
    }
    ctx.binding ||= {
      projectRoot: ctx.boundRoot,
      projectId: project.id,
      // Without the folder list: tasks from here stay in their own folder whatever else joins the project.
      ...(project.directory ? { projectDirectory: { workspace: project.directory.workspace, root: project.directory.root } } : {}),
      envKey: info.envKey,
    };
    ctx.project = project;
    ctx.projectName = match.name;
  } else {
    assertRealFolder(ctx.boundRoot);
  }

  if (checkRecursion) {
    if (process.env.DUET_DELEGATED === '1') {
      throw new Error('This session was itself handed a task through duet, so it cannot hand work on (anti-recursion guard).');
    }
    const active = activeCageRuns();
    if (active.length > 0) {
      throw new Error(`Reverse delegation is blocked while Duet-delegated Cage task(s) (${active.map((a) => a.taskId).join(', ')}) are running, to prevent agent loops. Complete the delegated task directly and return your final answer.`);
    }
  }

  return { state, policy };
}

/**
 * Whether `task` belongs to the currently authorized Cage project (shared across sessions/windows).
 * Does NOT require matching sessionId, so new windows on the same project can view history,
 * wait on tasks, and read full reports. Still enforces the project's identity and envKey.
 * A project with several folders is one project, whichever of them a session was opened in.
 */
function matchesProjectScope(task, ctx) {
  if (!task || task.from_agent !== 'claude') return false;
  const origin = task.meta?.cage_origin;
  if (origin?.source !== 'cage-mcp') return false;
  if (!origin.projectRoot || !task.cwd || !inside(realpath(task.cwd), origin.projectRoot)) return false;
  if (!ctx.project) return !origin.envKey && samePath(origin.projectRoot, ctx.boundRoot); // verifyWithCage: false
  return origin.envKey === ctx.binding.envKey && projectMismatch(origin, ctx.project, { anyFolder: true }) === null;
}

/** Verify `taskId` is readable inside the currently authorized Cage project (shared across sessions). */
function assertProjectReadableTask(taskId, ctx) {
  const task = hub().getTask(taskId);
  if (!matchesProjectScope(task, ctx)) {
    throw new Error(`Task ${taskId} is not accessible from this Cage project.`);
  }
  return task;
}

/**
 * Verify `taskId` may be mutated (`task_followup` or `task_cancel`) by this caller.
 * Viewing a task in the same project does NOT grant mutation authority; because one
 * Cage host plugin process may be shared across multiple terminals, mutation requires
 * the originator's opaque `control_token` (or explicit host-side user CLI action).
 */
function assertTaskMutationAuthorized(taskId, ctx, { action, controlToken }) {
  const task = assertProjectReadableTask(taskId, ctx);
  if (!samePath(task.meta.cage_origin.projectRoot, ctx.boundRoot)) {
    throw new Error(`Cannot ${action} task ${taskId}: it was created in another folder of this project. Viewing it here is allowed; ${action} it from a session in that folder, or run \`duet ${action === 'follow up' ? 'followup' : 'cancel'} ${taskId}\` on the host.`);
  }
  const expectedHash = task.meta?.cage_origin?.controlTokenHash || null;
  if (!expectedHash) {
    throw new Error(`Cannot ${action} task ${taskId}: this task has no verifiable originator token (shared viewing in this project remains allowed; use the host \`duet ${action === 'follow up' ? 'followup' : 'cancel'} ${taskId}\` command if you want to modify it).`);
  }
  if (!tokenMatches(controlToken, expectedHash)) {
    throw new Error(`Cannot ${action} task ${taskId}: missing or invalid originator control_token. Viewing tasks in the same project does not grant follow-up or cancel rights; pass the control_token returned when the task was created, or run \`duet ${action === 'follow up' ? 'followup' : 'cancel'} ${taskId}\` on the host.`);
  }
  return task;
}

/** Refuse a control token that is not from a task of this project folder. */
function assertKnownToken(controlToken, ctx) {
  const known = hub().listTasks({ from: 'claude', limit: 500 })
    .some((t) => matchesProjectScope(t, ctx) && samePath(t.meta.cage_origin.projectRoot, ctx.boundRoot) && tokenMatches(controlToken, t.meta.cage_origin.controlTokenHash));
  if (!known) throw new Error('This control_token is not from a task of this project. Pass the one an earlier result in this project gave you, or leave it out to start a new conversation.');
}

/**
 * The user picks the model and thinking level for every task from here, so nothing starts without
 * them: this returns the list to show, or null once both are given. The choice saved on the host is
 * neither used nor changed.
 */
async function modelQuestion(peer, a, ctx) {
  const models = a.model && a.model !== 'default' && !a.effort ? modelsFor(peer) : null;
  const efforts = models?.find((m) => m.slug === resolveModel(peer, a.model))?.efforts || [];
  // Antigravity's model names contain the level. For Codex it is asked too when the list cannot be read.
  const unknown = a.model && a.model !== 'default' && !a.effort && peer === 'codex' && !models?.length;
  if (a.model && !efforts.length && !unknown) return null;
  if (peer === 'antigravity') {
    const app = findApp();
    if (app) { try { await appModels(app); } catch { /* the list shows without quota */ } }
  }
  const last = hub().listTasks({ from: 'claude', to: peer, limit: 500 }).find((t) => matchesProjectScope(t, ctx));
  return [
    a.model
      ? `NOT STARTED. The thinking level is missing. ${unknown ? `The levels ${a.model} offers could not be read.` : `${a.model} offers: ${efforts.join(', ')}.`}`
      : `NOT STARTED. The user picks ${pretty[peer]}'s model and thinking level for every task.`,
    'Show the user the options below (in their language) and ask which model and thinking level to use for this task.',
    'Do not pick for them, and do not take over their answer for an earlier task.',
    `Then call ask_${peer} again with the same arguments plus model and effort ("default" if that is their answer).`,
    ...(last ? [`The last task here used: ${last.options.model || 'default'}${last.options.effort ? `, thinking ${last.options.effort}` : ''}.`] : []),
    '',
    formatOptions(peer, { me: 'claude', saved: false }),
  ].join('\n');
}

/** Render task details safely for Cage (relative folder path, no host-only await command, never exposes control_token). */
function describeForCage(task, boundRoot, { full = true } = {}) {
  let body = describe(task, { full });
  // A task from another folder of this project is shown relative to that folder, by the folder's name.
  const root = task.meta.cage_origin?.projectRoot || boundRoot;
  const below = task.cwd ? path.relative(root, realpath(task.cwd)).split(path.sep).join('/') : '';
  const rel = samePath(root, boundRoot) ? below || '.' : [path.basename(root), below].filter(Boolean).join('/');
  if (task.cwd) {
    body = body.replace(`Folder: ${task.cwd}`, `Folder: ${rel} (in this project)`);
  }
  return body;
}

function afterWaitForCage(task, waited, boundRoot, { controlToken = null } = {}) {
  const body = describeForCage(task, boundRoot);
  const tokenLine = controlToken
    ? `Control token (yours only; pass it as control_token to task_followup / task_cancel, and to the next ask_ tool in this project so that it goes on in the same conversation): ${controlToken}`
    : null;
  if (TERMINAL.has(task.status)) {
    return text(tokenLine ? `${body}\n\n${tokenLine}` : body);
  }
  return text([
    body,
    ...(tokenLine ? ['', tokenLine] : []),
    '',
    `Still ${task.status}${waited ? ` after ${waited}s` : ''}. Call task_wait with task_id="${task.id}" and wait_seconds=${CALL_SECONDS} to wait for completion.`,
  ].join('\n'));
}

// A real call that waited longer was given up on by the calling app within about a minute, and its
// answer, with the control token, was lost. So calls that start a task return before that.
const CALL_SECONDS = 50;

async function waitWithProgress(taskId, seconds, extra) {
  const token = extra?._meta?.progressToken;
  let n = 0;
  const timer = token !== undefined
    ? setInterval(() => {
      n += 1;
      extra.sendNotification({ method: 'notifications/progress', params: { progressToken: token, progress: n, message: `waiting for ${taskId}` } }).catch(() => {});
    }, 10000)
    : null;
  try { return await waitFor(taskId, seconds); } finally { if (timer) clearInterval(timer); }
}

/** Build the restricted MCP server. `projectDir` is the project selected in Cage when it started. */
export function buildCageMcpServer({ projectDir, profile = null, verifyWithCage = true } = {}) {
  const boundRoot = validateBoundProjectDir(projectDir);
  const contexts = new Map();
  const contextFor = (dir, startedIn = null) => {
    const key = pathKey(dir); // another spelling of the same path must not get a fresh binding
    if (!contexts.has(key)) {
      contexts.set(key, {
        boundRoot: dir,
        profile: profile ? path.resolve(profile) : null,
        verifyWithCage,
        startedIn,
        projectName: path.basename(dir),
        binding: null, // which project this folder is, fixed by the first verified call for it
        project: null, // the same project as Cage reported it at the latest call
      });
    }
    return contexts.get(key);
  };
  contextFor(boundRoot, folderKey(boundRoot));
  /** What a call is about: the project it names, never a default. */
  const contextOf = (a) => {
    const dir = namedProjectDir(a.project);
    if (!verifyWithCage && pathKey(dir) !== pathKey(boundRoot)) throw new Error('Only the bound project can be used without verification.');
    return contextFor(dir);
  };

  const state = loadState();
  const peers = ['codex', 'antigravity'].filter((p) => state.bridge?.[p]);
  const peerNames = peers.map((p) => pretty[p]).join(' and ') || 'host agents';
  const server = new McpServer(
    { name: 'duet-cage-host', version: CAGE_MCP_VERSION },
    {
      instructions: [
        'Duet restricted host bridge (works only in authorized shared projects).',
        `Available host peers: ${peerNames}.`,
        '- Read-only by default: file edits, isolated writes, host check commands, global model changes, and mailbox tools are disabled here.',
        '- project: always the absolute path of the project folder this conversation is working in (your own primary working directory). The project selected in the app\'s window may be another one, so there is no default. The other agent works in that folder, in its app\'s project for it (added if missing).',
        '- One conversation per project: keep the control_token of your first result and pass it to every later ask_ tool in this project, also after other work in between. The other agent then goes on in the conversation it already has. Leave it out only if you have none, or the user wants a new conversation.',
        '- Model: before every ask_ call, ask the user which model and thinking level to use, and pass their answer as model and effort. Without them nothing starts and you get the options to show. Skip the question only if the user already named them for this very task. Follow-ups keep the model of their task.',
        '- Pass cwd as a relative subdirectory inside the current project (or omit cwd for the project root). Arbitrary host paths are rejected.',
        '- Shared project viewing: any session in this same authorized project may use task_list, project_status, and task_wait to inspect tasks and read full results.',
        '- Task mutation: task_followup and task_cancel require the control_token returned when you created the task (viewing a task does not grant permission to modify or cancel it).',
        '- If your prompt starts with "[duet task <id>]", do the work yourself; reverse delegation is blocked server-side.',
      ].join('\n'),
    },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: false };
  const projectArg = z.string().describe('Absolute path of the project folder this conversation is working in: your own primary working directory. Not the project that happens to be selected in the app.');

  for (const peer of peers) {
    server.registerTool(`ask_${peer}`, {
      title: `Ask host ${pretty[peer]} (read-only, project-scoped)`,
      description: `Hand a read-only task to host ${pretty[peer]} inside your project. Pass the control_token of your earlier result in this project to go on in the same ${pretty[peer]} conversation; without it a new one starts. The user picks the model and thinking level each time: without model you get the options to show them, and nothing starts. Returns a task_id and the control_token; use task_wait for the result, and pass control_token to task_followup or task_cancel.`,
      inputSchema: {
        project: projectArg,
        control_token: z.string().optional().describe(`From any earlier result you got in this project (also from the other agent). ${pretty[peer]} then goes on in the conversation it already has with you, and still knows what was said. Leave it out only if you have none, or the user wants a new conversation.`),
        prompt: z.string().describe(`A self-contained brief for ${pretty[peer]} (goal, constraints, confirmed facts).`),
        model: z.string().optional().describe('The model the user chose for this task, or "default". Ask them every time; never pick it yourself or take it over from an earlier task.'),
        effort: z.string().optional().describe('The thinking level the user chose for this task, or "default". Not needed when it is part of the model\'s name.'),
        cwd: z.string().optional().describe('Relative subdirectory inside the bound project (omit or "." for project root). Absolute host paths are rejected.'),
        title: z.string().optional().describe('Short title for the task.'),
        allowed_paths: z.array(z.string()).optional().describe('Optional relative paths of interest.'),
        timeout_minutes: z.number().positive().max(24 * 60).optional().describe('Optional task timeout in minutes (default 60).'),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe(`Seconds to wait before returning (default 0, at most ${CALL_SECONDS}; then use task_wait).`),
        allow_edits: z.boolean().optional(),
        isolate: z.boolean().optional(),
        check: z.string().optional(),
        user_approval: z.string().optional(),
        resume_after_reset: z.boolean().optional(),
      },
    }, safe(async (a, extra) => {
      const ctx = contextOf(a);
      assertCageCallAuthorized(ctx, { checkRecursion: true });
      assertNoPrivilegedArgs(a);
      const scopedCwd = resolveScopedCwd(ctx.boundRoot, a.cwd);
      const scopedAllowed = validateScopedAllowedPaths(a.allowed_paths);
      // One token per caller and project, so the caller's later requests find its conversations.
      if (a.control_token) assertKnownToken(a.control_token, ctx);
      const question = await modelQuestion(peer, a, ctx);
      if (question) return text(question);
      const controlToken = a.control_token || `ct_${crypto.randomBytes(16).toString('hex')}`;
      const waitSeconds = Math.min(a.wait_seconds || 0, CALL_SECONDS);
      const task = await ask({
        among: (t) => matchesProjectScope(t, ctx),
        from: 'claude',
        to: peer,
        prompt: a.prompt,
        cwd: scopedCwd,
        title: a.title,
        allow_edits: false,
        isolate: false,
        model: a.model,
        effort: a.effort || 'default',
        allowed_paths: scopedAllowed,
        timeout_minutes: a.timeout_minutes,
        cage_origin: {
          source: 'cage-mcp',
          projectName: ctx.projectName,
          ...(ctx.binding || { projectRoot: ctx.boundRoot }),
          controlTokenHash: hashToken(controlToken),
        },
      });
      const done = waitSeconds ? await waitWithProgress(task.id, waitSeconds, extra) : task;
      if (waitSeconds) {
        assertCageCallAuthorized(ctx, { checkRecursion: false });
        assertProjectReadableTask(task.id, ctx);
      }
      return afterWaitForCage(done, waitSeconds, ctx.boundRoot, { controlToken });
    }));
  }

  server.registerTool('task_wait', {
    title: 'Wait for a project task',
    description: 'Get status and full result of any task belonging to this authorized project, waiting up to wait_seconds.',
    inputSchema: {
      project: projectArg,
      task_id: z.string(),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe(`Seconds to wait (default ${CALL_SECONDS}). The calling app may give up on longer calls; the task goes on, so call again.`),
    },
    annotations: readOnly,
  }, safe(async (a, extra) => {
    const ctx = contextOf(a);
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    assertProjectReadableTask(a.task_id, ctx);
    const secs = a.wait_seconds ?? CALL_SECONDS;
    const task = await waitWithProgress(a.task_id, secs, extra);
    // Re-verify project authorization right before returning results after waiting.
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    assertProjectReadableTask(a.task_id, ctx);
    return afterWaitForCage(task, secs, ctx.boundRoot);
  }));

  server.registerTool('task_followup', {
    title: 'Continue a finished project task',
    description: 'Send a read-only follow-up in the same host session. Requires the originator control_token returned when the task was created.',
    inputSchema: {
      project: projectArg,
      task_id: z.string(),
      prompt: z.string(),
      control_token: z.string().optional().describe('Originator control_token returned when the task was created.'),
      timeout_minutes: z.number().positive().max(24 * 60).optional(),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional(),
      allow_edits: z.boolean().optional(),
      isolate: z.boolean().optional(),
      check: z.string().optional(),
      user_approval: z.string().optional(),
      resume_after_reset: z.boolean().optional(),
    },
  }, safe(async (a, extra) => {
    const ctx = contextOf(a);
    const waitSeconds = Math.min(a.wait_seconds || 0, CALL_SECONDS);
    assertCageCallAuthorized(ctx, { checkRecursion: true });
    assertNoPrivilegedArgs(a);
    const prev = assertTaskMutationAuthorized(a.task_id, ctx, { action: 'follow up', controlToken: a.control_token });
    if (!peers.includes(prev.to_agent)) {
      throw new Error(`Target peer "${prev.to_agent}" is not enabled for Cage host MCP.`);
    }
    const task = await followUp({
      from: 'claude',
      taskId: a.task_id,
      prompt: a.prompt,
      allow_edits: false,
      model: prev.options.model || 'default', // what the user chose for this task
      effort: prev.options.effort || 'default',
      timeout_minutes: a.timeout_minutes,
      cage_origin: prev.meta.cage_origin,
    });
    const done = waitSeconds ? await waitWithProgress(task.id, waitSeconds, extra) : task;
    if (waitSeconds) {
      assertCageCallAuthorized(ctx, { checkRecursion: false });
      assertProjectReadableTask(task.id, ctx);
    }
    return afterWaitForCage(done, waitSeconds, ctx.boundRoot);
  }));

  server.registerTool('task_cancel', {
    title: 'Cancel a running project task',
    description: 'Stop a running task started in this project. Requires the originator control_token returned when the task was created.',
    inputSchema: {
      project: projectArg,
      task_id: z.string(),
      control_token: z.string().optional().describe('Originator control_token returned when the task was created.'),
    },
  }, safe(async (a) => {
    const ctx = contextOf(a);
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    assertTaskMutationAuthorized(a.task_id, ctx, { action: 'cancel', controlToken: a.control_token });
    return text(describeForCage(cancel(a.task_id), ctx.boundRoot, { full: false }));
  }));

  server.registerTool('task_list', {
    title: 'List tasks for this project',
    description: 'List all tasks belonging to this authorized project (shared across sessions in this project).',
    inputSchema: {
      project: projectArg,
      status: z.enum(['open', 'queued', 'running', 'done', 'failed', 'cancelled']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: readOnly,
  }, safe(async (a) => {
    const ctx = contextOf(a);
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    const all = hub().listTasks({ from: 'claude', status: a.status, limit: 200 })
      .filter((t) => matchesProjectScope(t, ctx))
      .slice(0, a.limit || 20)
      .map(refresh);
    if (!all.length) return text('No tasks in this project.');
    return text(all.map((t) => `${t.id}  claude→${t.to_agent}  ${t.status.padEnd(9)}  ${t.created_at.slice(0, 16)}  ${t.title}`).join('\n'));
  }));

  server.registerTool('project_status', {
    title: 'Filtered status for this project',
    description: 'Show host peer availability and open task count for this authorized project only.',
    inputSchema: { project: projectArg },
    annotations: readOnly,
  }, safe(async (a) => {
    const ctx = contextOf(a);
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    const [cx, ag] = await Promise.all([
      peers.includes('codex') ? codexInfo() : Promise.resolve(null),
      peers.includes('antigravity') ? antigravityInfo() : Promise.resolve(null),
    ]);
    const ownOpen = hub().listTasks({ from: 'claude', status: 'open', limit: 200 })
      .filter((t) => matchesProjectScope(t, ctx));
    const activeDelegated = activeCageRuns();
    const lines = [
      `Project: ${ctx.projectName}`,
      `Access mode: read-only (host-enforced)`,
      ...(cx ? [`Host Codex: ${cx.version ? 'available' : 'unavailable'}`] : []),
      ...(ag ? [`Host Antigravity: ${ag.app ? 'app running' : ag.cliVersion ? 'CLI available' : 'unavailable'} (non-Claude models only)`] : []),
      `Open tasks in this project: ${ownOpen.length}`,
      `Reverse delegation guard: ${activeDelegated.length ? `blocked (${activeDelegated.length} delegated task running)` : 'ready'}`,
      'Disabled here: allow_edits, isolate, check, user_approval, set_*_model, task_apply, task_discard, send_message, read_inbox',
    ];
    return text(lines.join('\n'));
  }));

  return server;
}

/** Run the restricted Cage host MCP server over stdio. */
export async function runCageMcpServer(opts) {
  await buildCageMcpServer(opts).connect(new StdioServerTransport());
}
