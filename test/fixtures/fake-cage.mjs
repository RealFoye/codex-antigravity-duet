#!/usr/bin/env node
// Stands in for Claude Cage 0.2.8 in tests.
// Reads state from FAKE_CAGE_STATE (JSON file) if set, logs invocations to FAKE_CAGE_LOG,
// and forwards `cage claude ...` / `cage account run <sel> -- ...` to fake-claude.mjs
// while stripping DUET_DELEGATED (matching the real Linux VM boundary).
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const FAKE_CLAUDE = path.join(HERE, 'fake-claude.mjs');
const args = process.argv.slice(2);

if (process.env.FAKE_CAGE_LOG) {
  fs.mkdirSync(path.dirname(process.env.FAKE_CAGE_LOG), { recursive: true });
  fs.appendFileSync(process.env.FAKE_CAGE_LOG, JSON.stringify({ args, cwd: process.cwd(), at: Date.now() }) + '\n');
}

function loadMockState() {
  const file = process.env.FAKE_CAGE_STATE;
  if (file && fs.existsSync(file)) {
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* fall through */ }
  }
  return {
    version: '0.2.8',
    ready: true,
    vm_running: true,
    account_locked: false,
    network_open: true,
    network_paused: false,
    projects: [],
    accounts: [{ id: 'acct-1', number: '01', name: 'work', label: 'work', status: 'ready', enabled: true, is_default: true, email: 'private-should-not-leak@example.com' }],
    default_account: 'work',
  };
}

const st = loadMockState();
const emitJson = (data, { status = 'completed', error = null } = {}) => {
  process.stdout.write(JSON.stringify({
    protocol: 1,
    version: st.version || '0.2.8',
    config_path: process.env.CLAUDE_CAGE_CONFIG || path.join(process.env.HOME || '', '.claude-cage', 'config.json'),
    status,
    ...(error ? { error } : {}),
    data,
  }) + '\n');
};

if (args[0] === 'version') {
  console.log(st.version || '0.2.8');
  process.exit(0);
}

if (args[0] === 'agent' && args[1] === 'call') {
  const op = args[2];
  if (st.unreachable) {
    process.stderr.write('cage daemon is not running\n');
    process.exit(1);
  }
  if (op === 'status') {
    if (st.account_locked) {
      emitJson({ ready: false, vm_running: Boolean(st.vm_running), account_locked: true }, { status: 'user_action_required', error: 'account_locked' });
      process.exit(3);
    }
    emitJson({
      ready: Boolean(st.ready),
      vm_running: Boolean(st.vm_running),
      account_locked: false,
      network_open: st.network_open !== false,
      network_paused: Boolean(st.network_paused),
      network_error: st.network_error || null,
      projects: st.projects || [],
      // What Cage 0.2.8 really returns: `projects` is a list of paths, and `project_groups` has no ID.
      ...(st.project_groups ? { project_groups: st.project_groups, project_errors: st.project_errors || null } : {}),
    });
    process.exit(0);
  }
  if (op === 'settings.get') {
    emitJson({
      // The real settings.get does not list projects at all.
      ...(st.project_groups ? {} : { projects: st.projects || [] }),
      host_tools: st.host_tools !== false,
      host_plugins_off: st.host_plugins_off || '',
    });
    process.exit(0);
  }
  if (op === 'claude-accounts.get') {
    emitJson({
      accounts: st.accounts || [],
      default_account: st.default_account || null,
    });
    process.exit(0);
  }
  process.stderr.write(`unknown operation: ${op}\n`);
  process.exit(2);
}

if (args[0] === 'status') {
  if (st.unreachable) { console.error('not running'); process.exit(1); }
  console.log(st.ready ? 'running (ready)' : 'stopped');
  process.exit(st.ready ? 0 : 1);
}

// Launch Claude inside the simulated Cage VM: `cage claude ...` or `cage account run <sel> -- ...`
let accountUsed = st.default_account || 'default';
let claudeArgs = null;
if (args[0] === 'claude') {
  claudeArgs = args.slice(1);
} else if (args[0] === 'account' && args[1] === 'run') {
  accountUsed = args[2];
  const sep = args.indexOf('--');
  claudeArgs = sep >= 0 ? args.slice(sep + 1) : args.slice(3);
}

if (!claudeArgs) {
  process.stderr.write(`fake-cage: unsupported args: ${args.join(' ')}\n`);
  process.exit(2);
}

// Simulate real Linux VM boundary: strip DUET_DELEGATED from guest env.
const guestEnv = { ...process.env };
delete guestEnv.DUET_DELEGATED;
delete guestEnv.SHIFTNOTE_READ_ONLY;
// Only the guest's per-session settings can supply the hook flag across this boundary.
const settingsIndex = claudeArgs.indexOf('--settings');
if (settingsIndex >= 0) {
  const settings = JSON.parse(claudeArgs[settingsIndex + 1]);
  if (settings.env?.SHIFTNOTE_READ_ONLY) guestEnv.SHIFTNOTE_READ_ONLY = settings.env.SHIFTNOTE_READ_ONLY;
}

const prompt = fs.readFileSync(0, 'utf8');

// Optional SLOW directive so cancel tests can verify the underlying guest process stops cleanly.
if (prompt.includes('CAGE_SLOW')) {
  const exitLog = process.env.FAKE_CAGE_EXIT_LOG;
  let stopped = false;
  const finish = (sig) => {
    if (stopped) return;
    stopped = true;
    if (exitLog) fs.appendFileSync(exitLog, `stopped:${sig}\n`);
    process.exit(143);
  };
  process.on('SIGTERM', () => finish('SIGTERM'));
  process.on('SIGINT', () => finish('SIGINT'));
  process.stdout.write(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'cage-slow-sess' }) + '\n');
  setTimeout(() => {
    if (exitLog) fs.appendFileSync(exitLog, 'completed-without-cancel\n');
    process.exit(0);
  }, 15000);
} else {
  const opt = (name) => { const i = claudeArgs.indexOf(name); return i >= 0 ? claudeArgs[i + 1] : null; };
  // Rewrite session IDs to cage-specific ones and tag output with account/cwd so tests can assert exact routing.
  const child = spawn(process.execPath, [FAKE_CLAUDE, ...claudeArgs], {
    cwd: process.cwd(),
    env: guestEnv,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  child.stdin.end(prompt);

  let buf = '';
  child.stdout.setEncoding('utf8').on('data', (chunk) => {
    buf += chunk;
    let nl;
    while ((nl = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const ev = JSON.parse(line);
        if (!opt('--resume') && ev.session_id === 'claude-sess-1') ev.session_id = `cage-sess-${accountUsed}`;
        if (ev.type === 'result' && typeof ev.result === 'string') {
          ev.result = `FAKE CAGE account=${accountUsed} host_delegated_leaked=${Boolean(guestEnv.DUET_DELEGATED)}\n${ev.result}`;
        }
        process.stdout.write(JSON.stringify(ev) + '\n');
      } catch {
        process.stdout.write(line + '\n');
      }
    }
  });
  child.stderr.pipe(process.stderr);
  process.on('SIGTERM', () => { try { child.kill('SIGTERM'); } catch { /* gone */ } });
  child.on('close', (code) => {
    if (buf.trim()) process.stdout.write(buf + '\n');
    process.exit(code ?? 1);
  });
}
