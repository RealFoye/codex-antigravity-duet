#!/usr/bin/env node
// Stands in for the Antigravity app's local server in tests. Usage:
//   fake-ag-app.mjs <daemonDir> <projectsDir>
// Writes <daemonDir>/hub_<port>.json like the app, then answers the RPCs duet uses.
// The fake agent reads directives from the message:
//   CMD:<command>;      asks to run a command (asks for approval under "Request review")
//   WRITE:path=text;    writes a file in the workspace (the app cannot stop this)
//   SLOW                takes 3 seconds
//   PLEASE FAIL         ends with an error and no answer
//   STOPPED             is stopped as if someone pressed stop in the app: no answer
//   DUET:<tool>;        calls a duet tool, which needs approval as in the real app
//   DUETRUN:<tool>;     calls a duet tool the user always allowed: no approval, runs 3 seconds
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const [daemonDir, projectsDir] = process.argv.slice(2);
const csrf = crypto.randomUUID();
const convs = {};
const log = [];
let n = 0;

const MODELS = [
  { label: 'Model A (Low)', modelOrAlias: { model: 'M_A_LOW' } },
  { label: 'Model A (High)', modelOrAlias: { model: 'M_A_HIGH' } },
  { label: 'Model B', modelOrAlias: { model: 'M_B' } },
  { label: 'Claude Sonnet 5.5 (Medium)', modelOrAlias: { model: 'M_CLAUDE' } },
];
// Per-model quota as the app reports it: remainingFraction is left out when it is 0.
const quota = { M_A_LOW: 1, M_A_HIGH: 1, M_B: 0.5, M_CLAUDE: 1 };
const resetTime = new Date(Date.now() + 2 * 3600 * 1000).toISOString();

function finish(c) {
  const cmds = c.pending.cmds;
  const text = c.pending.text;
  if (text.includes('EXHAUST')) {
    quota[c.pending.model || 'M_A_HIGH'] = 0; // the model's quota runs out mid-task
    c.steps.push({ type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_ERROR', error: { shortError: 'RESOURCE_EXHAUSTED: quota exceeded' } });
  } else if (text.includes('STOPPED')) {
    c.ended = 'EXECUTOR_TERMINATION_REASON_USER_CANCELED';
  } else if (text.includes('PLEASE FAIL')) {
    c.steps.push({ type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_ERROR', error: { shortError: 'fake app failure' } });
  } else {
    for (const [, f, body] of text.matchAll(/WRITE:([\w./-]+)=([^;]*);/g)) {
      fs.mkdirSync(path.dirname(path.join(c.workspace, f)), { recursive: true });
      fs.writeFileSync(path.join(c.workspace, f), body + '\n');
    }
    const response = [
      `APP RESULT conv=${c.id} project=${c.projectId || 'none'} preset=${c.annotations.permissionPreset} model=${c.pending.model || 'default'} title=${c.annotations.title || 'none'}`,
      `ran=[${cmds.ran.join(', ')}] denied=[${cmds.denied.join(', ')}] workspace=${c.workspace} messages=${c.messages}`,
      `PROMPT<<${text}>>`,
    ].join('\n');
    // The app reports usage on each model step, as strings; input there excludes cache reads.
    c.steps.push({ type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', status: 'CORTEX_STEP_STATUS_DONE', plannerResponse: { response }, metadata: { modelUsage: { inputTokens: '100', cacheReadTokens: '50', outputTokens: '20' } } });
  }
  c.status = 'CASCADE_RUN_STATUS_IDLE';
  c.pending = null;
  for (const w of c.waiters.splice(0)) w();
}

// Run the next queued command, or finish the turn.
function advance(c) {
  if (!c.pending || c.cancelled) return;
  const next = c.pending.queue.shift();
  if (next === undefined) { finish(c); return; }
  if (next.kind !== 'CMD') {
    const tool = next.value;
    const toolCall = { name: 'call_mcp_tool', argumentsJson: JSON.stringify({ Arguments: {}, ServerName: 'duet_bridge', ToolName: tool }) };
    if (next.kind === 'DUET') {
      c.steps.push({ type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING', metadata: { toolCall }, requestedInteraction: { permission: { resource: { action: 'mcp', target: `duet_bridge/${tool}` } } }, cmd: `mcp:${tool}` });
      return; // waits for HandleCascadeUserInteraction
    }
    const step = { type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_RUNNING', metadata: { toolCall } };
    c.steps.push(step);
    setTimeout(() => { step.status = 'CORTEX_STEP_STATUS_DONE'; c.pending.cmds.ran.push(`mcp:${tool}`); advance(c); }, 3000);
    return;
  }
  const cmd = next.value;
  if (c.annotations.permissionPreset === 'AGENT_PERMISSION_PRESET_REQUEST_REVIEW') {
    c.steps.push({ type: 'CORTEX_STEP_TYPE_GENERIC', status: 'CORTEX_STEP_STATUS_WAITING', requestedInteraction: { permission: { resource: { action: 'command', target: cmd } } }, cmd });
    return; // waits for HandleCascadeUserInteraction
  }
  c.steps.push({ type: 'CORTEX_STEP_TYPE_RUN_COMMAND', status: 'CORTEX_STEP_STATUS_DONE', runCommand: { commandLine: cmd } });
  c.pending.cmds.ran.push(cmd);
  setTimeout(() => advance(c), 50);
}

const handlers = {
  ListProjects: () => ({ projectIds: fs.readdirSync(projectsDir).filter((f) => f.endsWith('.json')).map((f) => f.slice(0, -5)) }),
  CreateProject: ({ project }) => {
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.writeFileSync(path.join(projectsDir, `${project.id}.json`), JSON.stringify(project, null, 2));
    return {};
  },
  GetCascadeModelConfigData: () => ({
    clientModelConfigs: MODELS.map((m) => ({ ...m, quotaInfo: { ...(quota[m.modelOrAlias.model] ? { remainingFraction: quota[m.modelOrAlias.model] } : {}), resetTime } })),
    defaultOverrideModelConfig: { modelOrAlias: { model: 'M_A_HIGH' } },
  }),
  // For the tests: set a model's remaining quota (0..1).
  FakeSetQuota: ({ model, remaining }) => { quota[model] = remaining; return {}; },
  StartCascade: (b) => {
    const id = `app-conv-${++n}`;
    convs[id] = {
      id, steps: [], status: 'CASCADE_RUN_STATUS_IDLE', annotations: {}, waiters: [], messages: 0, denyReasons: [],
      workspace: fileURLToPath(b.workspaceUris[0]), projectId: b.projectEnvConfig?.projectId || null,
    };
    return { cascadeId: id };
  },
  UpdateConversationAnnotations: ({ cascadeId, annotations }) => { Object.assign(convs[cascadeId].annotations, annotations); return {}; },
  SendUserCascadeMessage: ({ cascadeId, items, cascadeConfig }) => {
    const c = convs[cascadeId];
    const text = items.map((i) => i.text).join('\n');
    c.messages += 1;
    c.steps.push({ type: 'CORTEX_STEP_TYPE_USER_INPUT', status: 'CORTEX_STEP_STATUS_DONE', userInput: { items } });
    c.status = 'CASCADE_RUN_STATUS_RUNNING';
    const queue = [...text.matchAll(/(CMD|DUET|DUETRUN):([^;]*);/g)].map((m) => ({ kind: m[1], value: m[2] }));
    c.pending = { text, queue, cmds: { ran: [], denied: [] }, model: cascadeConfig?.plannerConfig?.requestedModel?.model };
    // Like the real app: a new conversation needs a model.
    if (!c.pending.model && !c.model) {
      c.steps.push({ type: 'CORTEX_STEP_TYPE_ERROR_MESSAGE', status: 'CORTEX_STEP_STATUS_DONE', errorMessage: { error: { shortError: 'failed to construct executor: plan model not specified; you must specify a valid model' } } });
      c.pending = null;
      c.status = 'CASCADE_RUN_STATUS_IDLE';
      return {};
    }
    c.model = c.pending.model || c.model;
    setTimeout(() => advance(c), text.includes('SLOW') ? 3000 : 50);
    return {};
  },
  WaitForConversationFullyIdle: ({ conversationId }) => {
    const c = convs[conversationId];
    if (c.status === 'CASCADE_RUN_STATUS_IDLE') return {};
    return new Promise((resolve) => c.waiters.push(() => resolve({})));
  },
  GetCascadeTrajectorySteps: ({ cascadeId, stepOffset = 0 }) => ({ steps: convs[cascadeId].steps.slice(stepOffset) }),
  GetCascadeTrajectory: ({ cascadeId }) => ({ trajectory: { trajectoryId: `traj-${cascadeId}`, steps: convs[cascadeId].steps, executorMetadatas: [{ terminationReason: convs[cascadeId].ended || 'EXECUTOR_TERMINATION_REASON_NO_TOOL_CALL' }] }, status: convs[cascadeId].status }),
  HandleCascadeUserInteraction: ({ cascadeId, interaction }) => {
    const c = convs[cascadeId];
    const s = c.steps[interaction.stepIndex];
    if (interaction.trajectoryId !== `traj-${cascadeId}` || !s || s.status !== 'CORTEX_STEP_STATUS_WAITING') throw new Error('bad interaction');
    if (interaction.permission?.allow) { s.status = 'CORTEX_STEP_STATUS_DONE'; c.pending.cmds.ran.push(s.cmd); } else { s.status = 'CORTEX_STEP_STATUS_ERROR'; c.pending.cmds.denied.push(s.cmd); c.denyReasons.push(interaction.permission?.userDenyInstruction || ''); }
    setTimeout(() => advance(c), 50);
    return {};
  },
  CancelCascadeInvocation: ({ cascadeId }) => {
    const c = convs[cascadeId];
    c.cancelled = true;
    c.status = 'CASCADE_RUN_STATUS_IDLE';
    for (const w of c.waiters.splice(0)) w();
    return {};
  },
  // For the tests themselves.
  FakeDelete: ({ cascadeId }) => { delete convs[cascadeId]; return {}; },
  FakeLog: () => ({ log, convs: Object.fromEntries(Object.entries(convs).map(([k, v]) => [k, { annotations: v.annotations, projectId: v.projectId, cancelled: Boolean(v.cancelled), messages: v.messages, denyReasons: v.denyReasons }])) }),
};

const server = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => { body += c; });
  req.on('end', async () => {
    const method = req.url.split('/').pop();
    const reply = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)); };
    if (req.headers['x-codeium-csrf-token'] !== csrf) return reply(403, { code: 'permission_denied', message: 'bad csrf token' });
    if (!handlers[method]) return reply(501, { code: 'unimplemented', message: `unimplemented: ${method}` });
    log.push(method);
    try { reply(200, await handlers[method](JSON.parse(body || '{}'))); } catch (e) { reply(400, { code: 'invalid_argument', message: e.message }); }
  });
});
server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  fs.mkdirSync(daemonDir, { recursive: true });
  fs.writeFileSync(path.join(daemonDir, `hub_${port}.json`), JSON.stringify({ pid: process.pid, httpsPort: 0, httpPort: port, lsVersion: 'fake-app', csrfToken: csrf }));
  process.stdout.write('READY\n');
});
process.on('SIGTERM', () => process.exit(0));
