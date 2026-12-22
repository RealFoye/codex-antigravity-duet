// Restricted host MCP server for Claude Cage (`duet cage-mcp --project-dir <DIR>`).
// Runs on the host machine on behalf of Claude Code inside the Cage Linux VM.
//
// Access & security boundaries enforced server-side (never relying on prompt compliance):
// - Binds strictly to the host project directory passed by Cage via `${PROJECT_DIR}`
//   and verifies it is an authorized mounted project in Cage with stable identity
//   (`projectId`, `envKey`, `projectRoot`) — fail-closed.
// - Accepts only validated relative subdirectories inside the bound project root
//   (no arbitrary host paths, no `..` traversal, no symlink escape).
// - Shared project-level READS: `task_list`, `project_status`, and `task_wait` are
//   shared across sessions/windows within the same authorized project (matched by
//   projectRoot + projectId + envKey, NOT by sessionId). `task_wait` re-verifies
//   project authorization right before returning results after long waits.
// - Separate MUTATION auth: `task_followup` and `task_cancel` require BOTH current
//   project authorization AND a per-task originator `control_token` (returned only
//   to the creating caller and stored only as a SHA-256 hash — never exposed by
//   `task_list` or `task_wait`, and never relying on a process-shared random ID).
//   Shared viewing does not grant mutation rights.
// - Read-only by default: refuses allow_edits=true, isolate=true, arbitrary check
//   commands, client-submitted user_approval, and resume_after_reset.
// - Server-side anti-recursion: refuses reverse delegation whenever a Duet-delegated
//   Cage Claude task is active for this project (or caller identity cannot be verified).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { hub, TERMINAL } from './hub.js';
import { delegate, followUp, waitFor, cancel, refresh, describe, MAX_WAIT_SECONDS } from './tasks.js';
import { PRETTY as pretty } from './agents.js';
import { loadState } from './state.js';
import { resolveClaudePolicy } from './claude-policy.js';
import { inspectCage, matchAuthorizedProject, activeCageRuns } from './cage.js';
import { getChoice } from './models.js';
import { codexInfo, antigravityInfo } from './status.js';

export const CAGE_MCP_VERSION = '0.9.0';
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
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
  if (!fs.existsSync(candidate)) {
    throw new Error(`Subdirectory "${raw}" does not exist inside the bound project.`);
  }
  if (!fs.statSync(candidate).isDirectory()) {
    throw new Error(`Path "${raw}" is not a directory.`);
  }
  const real = fs.realpathSync(candidate);
  if (!inside(real, boundRoot)) {
    throw new Error(`Path "${raw}" resolves outside the bound project via symlink; access denied.`);
  }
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
  if (!fs.existsSync(ctx.boundRoot) || !fs.statSync(ctx.boundRoot).isDirectory()) {
    throw new Error('The bound project directory is no longer available on the host.');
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
    const match = matchAuthorizedProject(info.projects, ctx.boundRoot);
    if (!match || !match.mounted) {
      throw new Error('The bound project is no longer an authorized mounted project in Cage (it may have been removed or switched); refusing stale binding.');
    }
    if (!match.id) {
      throw new Error('The authorized project in Cage is missing a stable project ID; refusing ambiguous binding.');
    }
    const matchingProjects = info.projects.filter((p) => (p.roots || [p.root]).some((r) => inside(ctx.boundRoot, realpath(r))));
    if (matchingProjects.length > 1) {
      const distinctTops = new Set(matchingProjects.map((p) => realpath(p.root)));
      if (distinctTops.size > 1 && !matchingProjects.some((p) => realpath(p.root) === ctx.boundRoot)) {
        throw new Error('Ambiguous project binding across multiple open Cage projects; refusing to dispatch to avoid cross-project confusion.');
      }
    }
    // If this MCP process already bound a projectId earlier and the same path was rebound to a DIFFERENT projectId, fail closed.
    if (ctx.initialProjectId && ctx.initialProjectId !== match.id) {
      throw new Error(`The bound path was rebound to a different Cage project identity ("${match.id}" vs original "${ctx.initialProjectId}"); restart the project session in Cage.`);
    }
    ctx.initialProjectId ||= match.id;
    ctx.projectName = match.name;
    ctx.projectId = match.id;
    ctx.envKey = info.envKey;
  }

  if (checkRecursion) {
    if (process.env.DUET_DELEGATED === '1') {
      throw new Error('This session was itself handed a task through duet, so it cannot hand work on (anti-recursion guard).');
    }
    const active = activeCageRuns(ctx.boundRoot);
    if (active.length > 0) {
      throw new Error(`Reverse delegation is blocked while Duet-delegated Cage task(s) (${active.map((a) => a.taskId).join(', ')}) are running in this project, to prevent agent loops. Complete the delegated task directly and return your final answer.`);
    }
  }

  return { state, policy };
}

/**
 * Whether `task` belongs to the currently authorized Cage project (shared across sessions/windows).
 * Does NOT require matching sessionId, so new windows on the same project can view history,
 * wait on tasks, and read full reports. Still enforces projectRoot + projectId + envKey.
 */
function matchesProjectScope(task, ctx) {
  if (!task || task.from_agent !== 'claude') return false;
  const origin = task.meta?.cage_origin;
  if (origin?.source !== 'cage-mcp') return false;
  if (!origin.projectRoot || realpath(origin.projectRoot) !== ctx.boundRoot) return false;
  if (!task.cwd || !inside(realpath(task.cwd), ctx.boundRoot)) return false;
  if (ctx.projectId || origin.projectId) {
    if (!ctx.projectId || !origin.projectId || origin.projectId !== ctx.projectId) return false;
  }
  if (ctx.envKey || origin.envKey) {
    if (!ctx.envKey || !origin.envKey || origin.envKey !== ctx.envKey) return false;
  }
  return true;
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
  const expectedHash = task.meta?.cage_origin?.controlTokenHash || null;
  if (!expectedHash) {
    throw new Error(`Cannot ${action} task ${taskId}: this task has no verifiable originator token (shared viewing in this project remains allowed; use the host \`duet ${action === 'follow up' ? 'followup' : 'cancel'} ${taskId}\` command if you want to modify it).`);
  }
  if (!tokenMatches(controlToken, expectedHash)) {
    throw new Error(`Cannot ${action} task ${taskId}: missing or invalid originator control_token. Viewing tasks in the same project does not grant follow-up or cancel rights; pass the control_token returned when the task was created, or run \`duet ${action === 'follow up' ? 'followup' : 'cancel'} ${taskId}\` on the host.`);
  }
  return task;
}

/** Render task details safely for Cage (relative folder path, no host-only await command, never exposes control_token). */
function describeForCage(task, boundRoot, { full = true } = {}) {
  let body = describe(task, { full });
  const rel = task.cwd ? (path.relative(boundRoot, realpath(task.cwd)).split(path.sep).join('/') || '.') : '.';
  if (task.cwd) {
    body = body.replace(`Folder: ${task.cwd}`, `Folder: ${rel} (bound Cage project)`);
  }
  return body;
}

function afterWaitForCage(task, waited, boundRoot, { controlToken = null } = {}) {
  const body = describeForCage(task, boundRoot);
  const tokenLine = controlToken
    ? `Control token (keep for task_followup / task_cancel by this originator only): ${controlToken}`
    : null;
  if (TERMINAL.has(task.status)) {
    return text(tokenLine ? `${body}\n\n${tokenLine}` : body);
  }
  return text([
    body,
    ...(tokenLine ? ['', tokenLine] : []),
    '',
    `Still ${task.status}${waited ? ` after ${waited}s` : ''}. Call task_wait with task_id="${task.id}" and wait_seconds=300 to wait for completion.`,
  ].join('\n'));
}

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

/** Build the restricted MCP server bound to one Cage project directory. */
export function buildCageMcpServer({ projectDir, profile = null, verifyWithCage = true } = {}) {
  const boundRoot = validateBoundProjectDir(projectDir);
  const ctx = {
    boundRoot,
    profile: profile ? path.resolve(profile) : null,
    verifyWithCage,
    projectName: path.basename(boundRoot),
    projectId: null,
    initialProjectId: null,
    envKey: null,
  };

  const state = loadState();
  const peers = ['codex', 'antigravity'].filter((p) => state.bridge?.[p]);
  const peerNames = peers.map((p) => pretty[p]).join(' and ') || 'host agents';
  const server = new McpServer(
    { name: 'duet-cage-host', version: CAGE_MCP_VERSION },
    {
      instructions: [
        'Duet restricted host bridge for Claude Code in Cage (bound strictly to the current authorized project).',
        `Available host peers: ${peerNames}.`,
        '- Read-only by default: file edits, isolated writes, host check commands, global model changes, and mailbox tools are disabled from Cage.',
        '- Pass cwd as a relative subdirectory inside the current project (or omit cwd for the project root). Arbitrary host paths are rejected.',
        '- Shared project viewing: any session in this same authorized project may use task_list, project_status, and task_wait to inspect tasks and read full results.',
        '- Task mutation: task_followup and task_cancel require the control_token returned when you created the task (viewing a task does not grant permission to modify or cancel it).',
        '- If your prompt starts with "[duet task <id>]", do the work yourself; reverse delegation is blocked server-side.',
      ].join('\n'),
    },
  );

  const readOnly = { readOnlyHint: true, openWorldHint: false };

  for (const peer of peers) {
    server.registerTool(`ask_${peer}`, {
      title: `Ask host ${pretty[peer]} (read-only, project-scoped)`,
      description: `Hand a read-only task to host ${pretty[peer]} inside the currently bound Cage project. Returns a task_id and originator control_token; use task_wait for the result, and pass control_token to task_followup or task_cancel.`,
      inputSchema: {
        prompt: z.string().describe(`A self-contained brief for ${pretty[peer]} (goal, constraints, confirmed facts).`),
        cwd: z.string().optional().describe('Relative subdirectory inside the bound project (omit or "." for project root). Absolute host paths are rejected.'),
        title: z.string().optional().describe('Short title for the task.'),
        allowed_paths: z.array(z.string()).optional().describe('Optional relative paths of interest.'),
        timeout_minutes: z.number().positive().max(24 * 60).optional().describe('Optional task timeout in minutes (default 60).'),
        wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Seconds to wait before returning (default 0).'),
        allow_edits: z.boolean().optional(),
        isolate: z.boolean().optional(),
        check: z.string().optional(),
        user_approval: z.string().optional(),
        resume_after_reset: z.boolean().optional(),
      },
    }, safe(async (a, extra) => {
      assertCageCallAuthorized(ctx, { checkRecursion: true });
      assertNoPrivilegedArgs(a);
      const scopedCwd = resolveScopedCwd(ctx.boundRoot, a.cwd);
      const scopedAllowed = validateScopedAllowedPaths(a.allowed_paths);
      const choice = getChoice(peer);
      const controlToken = `ct_${crypto.randomBytes(16).toString('hex')}`;
      const task = await delegate({
        from: 'claude',
        to: peer,
        prompt: a.prompt,
        cwd: scopedCwd,
        title: a.title,
        allow_edits: false,
        isolate: false,
        model: choice?.model || undefined,
        effort: choice?.effort || undefined,
        allowed_paths: scopedAllowed,
        timeout_minutes: a.timeout_minutes,
        cage_origin: {
          source: 'cage-mcp',
          projectRoot: ctx.boundRoot,
          projectName: ctx.projectName,
          projectId: ctx.projectId,
          envKey: ctx.envKey,
          controlTokenHash: hashToken(controlToken),
        },
      });
      const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
      if (a.wait_seconds) {
        assertCageCallAuthorized(ctx, { checkRecursion: false });
        assertProjectReadableTask(task.id, ctx);
      }
      return afterWaitForCage(done, a.wait_seconds, ctx.boundRoot, { controlToken });
    }));
  }

  server.registerTool('task_wait', {
    title: 'Wait for a project task',
    description: 'Get status and full result of any task belonging to this authorized Cage project, waiting up to wait_seconds.',
    inputSchema: {
      task_id: z.string(),
      wait_seconds: z.number().int().min(0).max(MAX_WAIT_SECONDS).optional().describe('Seconds to wait (default 300).'),
    },
    annotations: readOnly,
  }, safe(async (a, extra) => {
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    assertProjectReadableTask(a.task_id, ctx);
    const secs = a.wait_seconds ?? 300;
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
      timeout_minutes: a.timeout_minutes,
      cage_origin: prev.meta.cage_origin,
    });
    const done = a.wait_seconds ? await waitWithProgress(task.id, a.wait_seconds, extra) : task;
    if (a.wait_seconds) {
      assertCageCallAuthorized(ctx, { checkRecursion: false });
      assertProjectReadableTask(task.id, ctx);
    }
    return afterWaitForCage(done, a.wait_seconds, ctx.boundRoot);
  }));

  server.registerTool('task_cancel', {
    title: 'Cancel a running project task',
    description: 'Stop a running task started in this Cage project. Requires the originator control_token returned when the task was created.',
    inputSchema: {
      task_id: z.string(),
      control_token: z.string().optional().describe('Originator control_token returned when the task was created.'),
    },
  }, safe(async (a) => {
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    assertTaskMutationAuthorized(a.task_id, ctx, { action: 'cancel', controlToken: a.control_token });
    return text(describeForCage(cancel(a.task_id), ctx.boundRoot, { full: false }));
  }));

  server.registerTool('task_list', {
    title: 'List tasks for this Cage project',
    description: 'List all tasks belonging to this authorized Cage project (shared across sessions in this project).',
    inputSchema: {
      status: z.enum(['open', 'queued', 'running', 'done', 'failed', 'cancelled']).optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    annotations: readOnly,
  }, safe(async (a) => {
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    const all = hub().listTasks({ from: 'claude', status: a.status, limit: 200 })
      .filter((t) => matchesProjectScope(t, ctx))
      .slice(0, a.limit || 20)
      .map(refresh);
    if (!all.length) return text('No tasks in this Cage project.');
    return text(all.map((t) => `${t.id}  claude→${t.to_agent}  ${t.status.padEnd(9)}  ${t.created_at.slice(0, 16)}  ${t.title}`).join('\n'));
  }));

  server.registerTool('project_status', {
    title: 'Filtered status for this Cage project',
    description: 'Show host peer availability and open task count for this authorized Cage project only.',
    inputSchema: {},
    annotations: readOnly,
  }, safe(async () => {
    assertCageCallAuthorized(ctx, { checkRecursion: false });
    const [cx, ag] = await Promise.all([
      peers.includes('codex') ? codexInfo() : Promise.resolve(null),
      peers.includes('antigravity') ? antigravityInfo() : Promise.resolve(null),
    ]);
    const ownOpen = hub().listTasks({ from: 'claude', status: 'open', limit: 200 })
      .filter((t) => matchesProjectScope(t, ctx));
    const activeDelegated = activeCageRuns(ctx.boundRoot);
    const lines = [
      `Cage project: ${ctx.projectName}`,
      `Access mode: read-only (host-enforced)`,
      ...(cx ? [`Host Codex: ${cx.version ? 'available' : 'unavailable'}`] : []),
      ...(ag ? [`Host Antigravity: ${ag.app ? 'app running' : ag.cliVersion ? 'CLI available' : 'unavailable'} (non-Claude models only)`] : []),
      `Open tasks in this project: ${ownOpen.length}`,
      `Reverse delegation guard: ${activeDelegated.length ? `blocked (${activeDelegated.length} delegated Cage task running)` : 'ready'}`,
      'Phase 1 disabled from Cage: allow_edits, isolate, check, user_approval, set_*_model, task_apply, task_discard, send_message, read_inbox',
    ];
    return text(lines.join('\n'));
  }));

  return server;
}

/** Run the restricted Cage host MCP server over stdio. */
export async function runCageMcpServer(opts) {
  await buildCageMcpServer(opts).connect(new StdioServerTransport());
}
