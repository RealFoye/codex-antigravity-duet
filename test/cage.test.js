// Open-source Claude runtime selection (native | cage | off), bidirectional isolation,
// Mac <-> Cage 6-way communication, restricted Cage 0.2.8 host MCP plugin, and boundary checks.
// Runs entirely in throwaway HOMEs with mock executables; never touches real user config or CLIs.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync, execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { Hub } from '../src/hub.js';
import { reservedWord } from '../src/cage-plugin.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const FAKE_CODEX = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');
const FAKE_AGY = path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs');
const FAKE_CLAUDE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const FAKE_CAGE = path.join(ROOT, 'test', 'fixtures', 'fake-cage.mjs');
const TRAP_BIN = path.join(ROOT, 'test', 'fixtures', 'trap-bin.mjs');

const tmpRoots = [];
after(() => {
  for (const d of tmpRoots) fs.rmSync(d, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function waitUntil(pred, timeoutMs = 8000, stepMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return true;
    await new Promise((r) => setTimeout(r, stepMs));
  }
  return Boolean(pred());
}

function makeSandbox(label) {
  // Cage reports physical paths, so the test projects need them too (macOS: /var is a link).
  const home = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `duet-${label}-`)));
  tmpRoots.push(home);
  fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');
  const proj = path.join(home, 'projects', 'alpha');
  const sub = path.join(proj, 'src');
  const otherProj = path.join(home, 'projects', 'beta');
  const unshared = path.join(home, 'projects', 'private');
  for (const d of [sub, otherProj, unshared]) fs.mkdirSync(d, { recursive: true });
  execFileSync('git', ['-C', proj, 'init', '-q']);
  execFileSync('git', ['-C', proj, 'config', 'user.email', 'test@example.com']);
  execFileSync('git', ['-C', proj, 'config', 'user.name', 'test']);
  fs.writeFileSync(path.join(sub, 'hello.txt'), 'hello\n');
  execFileSync('git', ['-C', proj, 'add', '.']);
  execFileSync('git', ['-C', proj, 'commit', '-qm', 'init']);

  const cageStateFile = path.join(home, 'fake-cage-state.json');
  const writeCageState = (st) => fs.writeFileSync(cageStateFile, JSON.stringify(st, null, 2));
  writeCageState({
    version: '0.2.8',
    ready: true,
    vm_running: true,
    account_locked: false,
    network_open: true,
    network_paused: false,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [proj], mounted: true }],
    accounts: [{ id: 'acct-1', number: '01', name: 'work', label: 'work', status: 'ready', enabled: true, is_default: true, email: 'secret@example.com' }],
    default_account: 'work',
  });

  return { home, proj, sub, otherProj, unshared, cageStateFile, writeCageState };
}

function makeEnv(home, overrides = {}) {
  const env = {
    ...process.env,
    HOME: home,
    DUET_HOME: path.join(home, '.duet'),
    DUET_CODEX_BIN: FAKE_CODEX,
    DUET_AGY_BIN: FAKE_AGY,
    DUET_AG_DAEMON_DIR: path.join(home, 'no-app'),
    DUET_SKIP_SERVER_CHECK: '1',
    ...overrides,
  };
  for (const k of ['CODEX_HOME', 'DUET_DELEGATED', 'DUET_MAX_ROUNDS', 'DUET_QUOTA_STOP_PCT', 'CLAUDE_CAGE_CONFIG']) {
    if (!(k in overrides)) delete env[k];
  }
  return env;
}

function cli(env, ...args) {
  const r = spawnSync(process.execPath, [CLI, ...args], { env, encoding: 'utf8', timeout: 90000 });
  return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '', out: `${r.stdout || ''}${r.stderr || ''}` };
}

function countLines(file) {
  if (!file || !fs.existsSync(file)) return 0;
  return fs.readFileSync(file, 'utf8').trim().split('\n').filter(Boolean).length;
}

const textOf = (r) => r.content.map((c) => c.text).join('\n');

async function mcpClient(env, args) {
  const client = new Client({ name: 'test-client', version: '0' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, ...args], env, stderr: 'pipe' }));
  if (args[0] === 'cage-mcp') {
    // Every call names its project, and every new task the model the user chose; a session here works in
    // the folder the server was started for.
    const call = client.callTool.bind(client);
    client.callTool = (req, ...rest) => call({ ...req, arguments: { project: args[2], ...(req.name.startsWith('ask_') ? { model: 'default' } : {}), ...req.arguments } }, ...rest);
  }
  return client;
}

// =========================================================================================
// 1. Open-source compatibility matrix (4 environment states, upgrade, off, corrupt, isolation)
// =========================================================================================

test('compatibility matrix: native-only, cage-only, both, and neither behave without guessing', () => {
  // (a) Native-only: Cage trap is NEVER executed (count = 0).
  {
    const sb = makeSandbox('mat-native');
    const cageTrapLog = path.join(sb.home, 'cage-trap.log');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: FAKE_CLAUDE,
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
      FAKE_CAGE_LOG: cageTrapLog,
    });
    const inst = cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native');
    assert.equal(inst.code, 0, inst.out);
    assert.equal(cli(env, 'status').code, 0);
    assert.equal(cli(env, 'verify').code, 0);
    const d = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Native only check');
    assert.equal(d.code, 0, d.out);
    assert.match(d.out, /FAKE CLAUDE/);
    assert.equal(countLines(cageTrapLog), 0, 'native mode must never invoke Cage');
  }

  // (b) Cage-only (no native Claude installed): explicit `--claude-runtime cage` works directly;
  //     unattended `--agents ...,claude` without `--claude-runtime` refuses to guess.
  {
    const sb = makeSandbox('mat-cage-only');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: path.join(sb.home, 'no-claude'),
      DUET_CAGE_BIN: FAKE_CAGE,
      FAKE_CAGE_STATE: sb.cageStateFile,
    });
    const guess = cli(env, 'install', '--agents', 'codex,antigravity,claude');
    assert.equal(guess.code, 1);
    assert.match(guess.out, /explicit Claude runtime selection|--claude-runtime native\|cage/);

    const ok = cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage');
    assert.equal(ok.code, 0, ok.out);
    assert.match(ok.out, /Claude Code \(Cage\)/);
  }

  // (c) Both installed: unattended install never guesses which runtime to use.
  {
    const sb = makeSandbox('mat-both');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: FAKE_CLAUDE,
      DUET_CAGE_BIN: FAKE_CAGE,
      FAKE_CAGE_STATE: sb.cageStateFile,
    });
    const amb = cli(env, 'install', '--agents', 'codex,antigravity,claude');
    assert.equal(amb.code, 1);
    assert.match(amb.out, /Both native Claude Code and Claude Cage are detected/);
    assert.match(amb.out, /--claude-runtime native\|cage/);

    // Plain `duet install` without --agents sets up non-Claude agents and prints a notice rather than guessing.
    const auto = cli(env, 'install');
    assert.equal(auto.code, 0, auto.out);
    assert.match(auto.out, /Setting duet up for: Codex, Antigravity/);
    assert.match(auto.out, /did not guess a Claude runtime/);
  }

  // (d) Neither installed: explains prerequisites and allows skipping.
  {
    const sb = makeSandbox('mat-neither');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: path.join(sb.home, 'no-claude'),
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });
    const miss = cli(env, 'install', '--agents', 'codex,antigravity,claude');
    assert.equal(miss.code, 1);
    assert.match(miss.out, /Neither native Claude Code nor Claude Cage was found/);
    assert.match(miss.out, /--claude-runtime off/);

    const skip = cli(env, 'install', '--agents', 'codex,antigravity');
    assert.equal(skip.code, 0, skip.out);
  }
});

test('legacy upgrades: genuine native-only keeps working, ambiguous legacy asks to confirm, Antigravity Claude preserved', async () => {
  // (a) Genuine native-only user upgrading from <=0.8.1 (claudeMcpAdded + explicit model.claude.via='claude-code', no Cage).
  {
    const sb = makeSandbox('upg-native');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: true,
    }));
    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    db.setPref('model.claude', { model: 'sonnet', effort: null, via: 'claude-code' });
    db.close();
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: FAKE_CLAUDE,
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });
    const d = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Legacy native ok');
    assert.equal(d.code, 0, d.out);
    assert.match(d.out, /FAKE CLAUDE/);
  }

  // (b) Ambiguous historical auto-detect (bridge.claude=true, no claudeCode, no claudeMcpAdded, no model.claude).
  {
    const sb = makeSandbox('upg-ambig');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: false,
    }));
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: TRAP_BIN,
      DUET_CAGE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: path.join(sb.home, 'ambig-trap.log'),
    });
    const d = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'Should confirm first');
    assert.equal(d.code, 1);
    assert.match(d.out, /Confirm where Claude Code should run/);
    assert.equal(countLines(path.join(sb.home, 'ambig-trap.log')), 0);
  }

  // (c) Explicit Antigravity Claude user preserved as independent provider.
  {
    const sb = makeSandbox('upg-agclaude');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: path.join(sb.home, 'no-claude'),
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });
    assert.equal(cli(env, 'install', '--agents', 'codex,antigravity').code, 0);
    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    db.setPref('model.claude', { model: 'claude-sonnet-5-5-medium', effort: null, via: 'antigravity' });
    db.close();
    const cx = await mcpClient(env, ['mcp', '--as', 'codex']);
    try {
      const tools = (await cx.listTools()).tools.map((t) => t.name);
      assert.ok(tools.includes('ask_claude'), 'Codex keeps ask_claude for independent Antigravity provider');
      const opts = textOf(await cx.callTool({ name: 'claude_models', arguments: {} }));
      assert.match(opts, /independent provider/);
      assert.match(opts, /claude-sonnet-5-5-medium/);
    } finally { await cx.close(); }
  }
});

test('runtime=off disables all Claude routes (zero calls to native & Cage) while keeping Codex <-> Antigravity alive', async () => {
  const sb = makeSandbox('off-mode');
  const trapLog = path.join(sb.home, 'off-trap.log');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_CAGE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: trapLog,
  });

  const inst = cli(env, 'install', '--agents', 'codex,antigravity', '--claude-runtime', 'off');
  assert.equal(inst.code, 0, inst.out);
  assert.equal(cli(env, 'status').code, 0);
  assert.equal(cli(env, 'status', '--no-probe').code, 0);
  const ver = cli(env, 'verify');
  assert.equal(ver.code, 0, ver.out);
  assert.match(ver.out, /Claude Code: disabled \(claudeCode\.runtime = off\)/);

  // Neither Codex nor Antigravity exposes ask_claude when runtime=off (peersOf must not re-add it!).
  const cx = await mcpClient(env, ['mcp', '--as', 'codex']);
  const ag = await mcpClient(env, ['mcp', '--as', 'antigravity']);
  try {
    const cxTools = (await cx.listTools()).tools.map((t) => t.name);
    const agTools = (await ag.listTools()).tools.map((t) => t.name);
    assert.ok(!cxTools.includes('ask_claude'), 'Codex must not expose ask_claude in off mode');
    assert.ok(!agTools.includes('ask_claude'), 'Antigravity must not expose ask_claude in off mode');

    // Antigravity Claude models are also blocked.
    const badModel = await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'claude-sonnet-5-5-medium' } });
    assert.ok(badModel.isError);
    assert.match(textOf(badModel), /blocked|disabled/i);

    // Codex <-> Antigravity non-Claude tasks still work cleanly.
    await cx.callTool({ name: 'set_antigravity_model', arguments: { model: 'agy-model-a-low' } });
    const r = await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'OFF_MODE_AG_OK', cwd: sb.proj, wait_seconds: 20 } });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /OFF_MODE_AG_OK/);
  } finally {
    await cx.close();
    await ag.close();
  }

  // Direct CLI delegate to Claude is rejected.
  const cl = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'nope');
  assert.equal(cl.code, 1);
  assert.match(cl.out, /disabled/);
  assert.equal(countLines(trapLog), 0, 'neither native Claude nor Cage may be executed in off mode');
});

test('corrupted state.json pauses Claude (zero fallback) while preserving Codex <-> Antigravity, and device settings stay isolated per HOME', () => {
  const sbA = makeSandbox('corrupt-a');
  const sbB = makeSandbox('iso-b');
  const trapLog = path.join(sbA.home, 'corrupt-trap.log');

  fs.mkdirSync(path.join(sbA.home, '.duet'), { recursive: true });
  fs.writeFileSync(path.join(sbA.home, '.duet', 'state.json'), '{not valid json');
  const envA = makeEnv(sbA.home, { DUET_CLAUDE_BIN: TRAP_BIN, DUET_CAGE_BIN: TRAP_BIN, DUET_TRAP_LOG: trapLog });

  const failClaude = cli(envA, 'delegate', '--to', 'claude', '--cwd', sbA.proj, 'nope');
  assert.equal(failClaude.code, 1);
  assert.match(failClaude.out, /corrupted/);
  assert.equal(countLines(trapLog), 0);

  // Codex <-> Antigravity non-Claude still works despite corrupted state.
  const okAg = cli(envA, 'delegate', '--to', 'antigravity', '--cwd', sbA.proj, '--model', 'agy-model-a-low', '--wait', '20', 'STILL_WORKS');
  assert.equal(okAg.code, 0, okAg.out);
  assert.match(okAg.out, /STILL_WORKS/);

  // User B in separate HOME is completely unaffected by user A's state.
  const envB = makeEnv(sbB.home, { DUET_CLAUDE_BIN: FAKE_CLAUDE, DUET_CAGE_BIN: path.join(sbB.home, 'no-cage') });
  assert.equal(cli(envB, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native').code, 0);
  const okB = cli(envB, 'delegate', '--to', 'claude', '--cwd', sbB.proj, '--wait', '20', 'USER_B_NATIVE');
  assert.equal(okB.code, 0, okB.out);
  assert.match(okB.out, /USER_B_NATIVE/);
});

// =========================================================================================
// 2. Gate 1: Zero misinvocation of host native Claude in Cage mode (PATH + ~/.local/bin trap)
// =========================================================================================

test('Gate 1 (zero misinvocation): Cage mode executes native Claude 0 times across all operations and blocks Antigravity Claude', async () => {
  const sb = makeSandbox('gate1-zero');
  const trapLog = path.join(sb.home, 'native-claude-trap.log');

  // Put trap `claude` on BOTH PATH and ~/.local/bin, and do NOT set DUET_CLAUDE_BIN.
  const fakePathDir = path.join(sb.home, 'fake-path');
  const localBinDir = path.join(sb.home, '.local', 'bin');
  fs.mkdirSync(fakePathDir, { recursive: true });
  fs.mkdirSync(localBinDir, { recursive: true });
  if (process.platform === 'win32') {
    const bat = `@echo off\r\n"${process.execPath}" "${TRAP_BIN}" %*\r\n`;
    fs.writeFileSync(path.join(fakePathDir, 'claude.cmd'), bat);
    fs.writeFileSync(path.join(localBinDir, 'claude.cmd'), bat);
  } else {
    fs.copyFileSync(TRAP_BIN, path.join(fakePathDir, 'claude'));
    fs.copyFileSync(TRAP_BIN, path.join(localBinDir, 'claude'));
    fs.chmodSync(path.join(fakePathDir, 'claude'), 0o755);
    fs.chmodSync(path.join(localBinDir, 'claude'), 0o755);
  }

  // Seed legacy ~/.claude.json and legacy Antigravity Claude preferences.
  fs.writeFileSync(path.join(sb.home, '.claude.json'), JSON.stringify({ mcpServers: { duet: { command: 'old' } } }));
  const env = makeEnv(sb.home, {
    PATH: `${fakePathDir}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
    DUET_TRAP_LOG: trapLog,
  });
  delete env.DUET_CLAUDE_BIN;

  const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
  db.setPref('model.claude', { model: 'claude-sonnet-5-5-medium', effort: null, via: 'antigravity' });
  db.setPref('model.antigravity', { model: 'agy-model-a-high', effort: null, fallback: 'claude-sonnet-5-5-medium' });
  db.close();

  // Install, plugin install, status (normal & --no-probe), verify, sync.
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage').code, 0);
  const prev = cli(env, 'cage-plugin', 'preview');
  assert.equal(prev.code, 0);
  assert.match(prev.out, /\$\{PROJECT_DIR\}/);
  assert.match(prev.out, /"kind": "host"/);
  assert.equal(cli(env, 'cage-plugin', 'install', '--yes').code, 0);

  const stNoProbe = cli(env, 'status', '--no-probe');
  assert.equal(stNoProbe.code, 0, stNoProbe.out);
  assert.match(stNoProbe.out, /Runtime selected: Cage/);
  assert.match(stNoProbe.out, /not probed \(--no-probe\)/);

  const st = cli(env, 'status');
  assert.equal(st.code, 0, st.out);
  assert.match(st.out, /OK Runtime selected: Cage/);
  assert.match(st.out, /OK Cage reachable: ready \(cage 0\.2\.8, 1 authorized shared project\(s\)\)/);
  assert.match(st.out, /OK Reverse host plugin: registered/);
  assert.match(st.out, /Live communication verified: not verified yet/);

  const ver = cli(env, 'verify');
  assert.equal(ver.code, 0, ver.out);
  assert.match(ver.out, /OK    Claude Code: runtime: Cage/);
  assert.match(ver.out, /OK    Claude Code: Cage: reachable and ready/);
  assert.match(ver.out, /OK    Claude Code: Cage host plugin: starts and offers ask_codex/);
  assert.equal(reservedWord({ name: 'ask', description: 'Works.\nVM only' }), 'vm');
  assert.equal(reservedWord({ name: 'ask', inputSchema: { properties: { cwd: { description: 'in the Cage project' } } } }), 'cage');
  assert.equal(reservedWord({ name: 'ask', description: 'package, guesthouse, vms' }), null);

  assert.equal(cli(env, 'sync').code, 0);
  assert.equal(cli(env, 'sync', '--apply').code, 0);

  // Rules must NOT suggest native `claude --resume` or Antigravity Claude fallback.
  const codexRules = fs.readFileSync(path.join(sb.home, '.codex', 'AGENTS.md'), 'utf8');
  const agRules = fs.readFileSync(path.join(sb.home, '.gemini', 'config', 'plugins', 'duet', 'rules', 'duet-bridge.md'), 'utf8');
  assert.doesNotMatch(codexRules, /claude --resume/);
  assert.doesNotMatch(agRules, /claude --resume/);
  assert.doesNotMatch(codexRules, /Claude model when Gemini runs out/);

  // Antigravity models list excludes Claude; selecting or falling back to Claude in Antigravity is blocked!
  assert.doesNotMatch(cli(env, 'models', '--for', 'antigravity').out, /claude-sonnet/i);
  assert.equal(cli(env, 'model', '--for', 'antigravity', 'claude-sonnet-5-5-medium').code, 1);
  assert.equal(cli(env, 'model', '--for', 'antigravity', 'agy-model-a-low', '--fallback', 'claude-sonnet-5-5-medium').code, 1);
  assert.equal(cli(env, 'model', '--for', 'claude', 'claude-sonnet-5-5-medium', '--via', 'antigravity').code, 1);
  assert.equal(cli(env, 'delegate', '--to', 'antigravity', '--cwd', sb.proj, '--model', 'claude-sonnet-5-5-medium', 'blocked').code, 1);

  // Set Claude model cleanly for Cage, run normal task, follow-up, failure, and limit-hit + resume.
  assert.equal(cli(env, 'model', '--for', 'claude', 'sonnet').code, 0);
  const t1 = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'GATE1_RUN');
  assert.equal(t1.code, 0, t1.out);
  assert.match(t1.out, /FAKE CAGE account=acct-1/);
  assert.match(t1.out, /shiftnote=1\b/);
  assert.match(t1.out, /Shown in: Claude Cage/);
  assert.doesNotMatch(t1.out, /claude --resume/);
  const id1 = t1.out.match(/Task (t_[0-9a-f]+)/)[1];

  const fu = cli(env, 'followup', id1, '--wait', '20', 'GATE1_FOLLOWUP');
  assert.equal(fu.code, 0, fu.out);
  assert.match(fu.out, /resume=cage-sess-acct-1/);
  assert.match(fu.out, /shiftnote=1\b/);

  const fail = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'PLEASE FAIL');
  assert.equal(fail.code, 1);
  const lim = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'LIMITHIT');
  assert.equal(lim.code, 1);

  // Uninstall in Cage mode must ALSO never touch native `claude` or delete user's old ~/.claude.json!
  assert.equal(cli(env, 'uninstall').code, 0);
  assert.ok(fs.existsSync(path.join(sb.home, '.claude.json')), 'old ~/.claude.json preserved untouched');
  assert.equal(countLines(trapLog), 0, 'native host Claude MUST be executed 0 times across entire lifecycle');
});

// =========================================================================================
// 3. Gate 2: Full 6-way communication (Cage mode & native mode) with distinct markers
// =========================================================================================

test('Gate 2 (6-way communication in Cage mode): all 6 directions, follow-up, wait, and real child cancel', async () => {
  const sb = makeSandbox('gate2-6way');
  const trapLog = path.join(sb.home, 'trap.log');
  const exitLog = path.join(sb.home, 'cage-exit.log');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: trapLog,
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
    FAKE_CAGE_EXIT_LOG: exitLog,
  });

  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage', '--install-cage-plugin').code, 0);
  assert.equal(cli(env, 'model', '--for', 'codex', 'default').code, 0);
  assert.equal(cli(env, 'model', '--for', 'antigravity', 'agy-model-a-low').code, 0);
  assert.equal(cli(env, 'model', '--for', 'claude', 'sonnet').code, 0);

  const cx = await mcpClient(env, ['mcp', '--as', 'codex']);
  const ag = await mcpClient(env, ['mcp', '--as', 'antigravity']);
  const cageCl = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);

  try {
    // 1. Mac Codex -> Mac Antigravity
    const d1 = textOf(await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'MARK_1_CX_TO_AG', cwd: sb.proj, wait_seconds: 20 } }));
    assert.match(d1, /codex → antigravity — DONE/);
    assert.match(d1, /PROMPT<<[\s\S]*MARK_1_CX_TO_AG/);

    // 2. Mac Antigravity -> Mac Codex
    const d2 = textOf(await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'MARK_2_AG_TO_CX', cwd: sb.proj, wait_seconds: 20 } }));
    assert.match(d2, /antigravity → codex — DONE/);
    assert.match(d2, /PROMPT<<MARK_2_AG_TO_CX>>/);

    // 3. Mac Codex -> Cage Claude (first + follow-up)
    const d3 = textOf(await cx.callTool({ name: 'ask_claude', arguments: { prompt: 'MARK_3_CX_TO_CAGE', cwd: sb.sub, wait_seconds: 20 } }));
    assert.match(d3, /codex → claude \(in Cage\) — DONE/);
    assert.match(d3, /FAKE CAGE account=acct-1/);
    assert.match(d3, /PROMPT<<MARK_3_CX_TO_CAGE>>/);
    const id3 = d3.match(/Task (t_[0-9a-f]+)/)[1];
    const d3f = textOf(await cx.callTool({ name: 'task_followup', arguments: { task_id: id3, prompt: 'MARK_3_FOLLOWUP', wait_seconds: 20 } }));
    assert.match(d3f, /resume=cage-sess-acct-1/);
    assert.match(d3f, /PROMPT<<MARK_3_FOLLOWUP>>/);

    // 4. Mac Antigravity -> Cage Claude (first + follow-up + cancel killing guest child)
    const d4 = textOf(await ag.callTool({ name: 'ask_claude', arguments: { prompt: 'MARK_4_AG_TO_CAGE', cwd: sb.proj, wait_seconds: 20 } }));
    assert.match(d4, /antigravity → claude \(in Cage\) — DONE/);
    assert.match(d4, /PROMPT<<MARK_4_AG_TO_CAGE>>/);
    const slowStart = textOf(await ag.callTool({ name: 'ask_claude', arguments: { prompt: 'CAGE_SLOW', cwd: sb.proj, wait_seconds: 0 } }));
    const slowId = slowStart.match(/Task (t_[0-9a-f]+)/)[1];
    const slowEvents = path.join(sb.home, '.duet', 'jobs', slowId, 'events.jsonl');
    assert.ok(await waitUntil(() => fs.existsSync(slowEvents) && fs.readFileSync(slowEvents, 'utf8').includes('cage-slow-sess')), 'CAGE_SLOW child did not start in time');
    const cancelled = textOf(await ag.callTool({ name: 'task_cancel', arguments: { task_id: slowId } }));
    assert.match(cancelled, /CANCELLED/);
    if (process.platform === 'win32') {
      const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
      const childPid = db.getTask(slowId)?.meta?.child_pid;
      db.close();
      const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } };
      if (childPid) assert.ok(await waitUntil(() => !alive(childPid)), 'cancelling a Cage task on Windows must terminate the child process');
      assert.ok(!fs.existsSync(exitLog) || !/completed-without-cancel/.test(fs.readFileSync(exitLog, 'utf8')));
    } else {
      assert.ok(await waitUntil(() => fs.existsSync(exitLog) && /stopped:SIGTERM/.test(fs.readFileSync(exitLog, 'utf8'))), 'cancelling a Cage task must terminate the underlying child process');
    }

    // 5. Cage Claude -> Mac Codex (first + task_wait + follow-up + cancel with originator control_token)
    const d5Start = await cageCl.callTool({ name: 'ask_codex', arguments: { prompt: 'MARK_5_CAGE_TO_CX', cwd: 'src', wait_seconds: 0 } });
    assert.ok(!d5Start.isError, textOf(d5Start));
    assert.doesNotMatch(textOf(d5Start), /bin\/duet\.js" await/, 'Cage must not receive a host-only await command');
    const id5 = textOf(d5Start).match(/Task (t_[0-9a-f]+)/)[1];
    const tok5 = textOf(d5Start).match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];
    const d5 = textOf(await cageCl.callTool({ name: 'task_wait', arguments: { task_id: id5, wait_seconds: 20 } }));
    assert.match(d5, /claude → codex — DONE/);
    assert.match(d5, /PROMPT<<MARK_5_CAGE_TO_CX>>/);
    assert.match(d5, /shiftnote=1\b/);
    assert.match(d5, /Folder: src \(in this project\)/);
    const d5f = textOf(await cageCl.callTool({ name: 'task_followup', arguments: { task_id: id5, prompt: 'MARK_5_FOLLOWUP', control_token: tok5, wait_seconds: 20 } }));
    assert.match(d5f, /resume=fake-thread-1/);
    assert.match(d5f, /PROMPT<<MARK_5_FOLLOWUP>>/);
    assert.match(d5f, /shiftnote=1\b/);

    const d5Slow = textOf(await cageCl.callTool({ name: 'ask_codex', arguments: { prompt: 'SLOW cancel from cage', wait_seconds: 0 } }));
    const id5Slow = d5Slow.match(/Task (t_[0-9a-f]+)/)[1];
    const tok5Slow = d5Slow.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];
    const d5Can = await cageCl.callTool({ name: 'task_cancel', arguments: { task_id: id5Slow, control_token: tok5Slow } });
    assert.ok(!d5Can.isError);
    assert.match(textOf(d5Can), /CANCELLED/);

    // 6. Cage Claude -> Mac Antigravity (first + follow-up + filtered status + scoped task_list)
    const d6 = textOf(await cageCl.callTool({ name: 'ask_antigravity', arguments: { prompt: 'MARK_6_CAGE_TO_AG', wait_seconds: 20 } }));
    assert.match(d6, /claude → antigravity — DONE/);
    assert.match(d6, /shiftnote=1\b/);
    assert.match(d6, /PROMPT<<[\s\S]*MARK_6_CAGE_TO_AG/);
    const id6 = d6.match(/Task (t_[0-9a-f]+)/)[1];
    const tok6 = d6.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];
    const d6f = textOf(await cageCl.callTool({ name: 'task_followup', arguments: { task_id: id6, prompt: 'MARK_6_FOLLOWUP', control_token: tok6, wait_seconds: 20 } }));
    assert.match(d6f, /resumed=true/);
    assert.match(d6f, /shiftnote=1\b/);
    assert.match(d6f, /PROMPT<<MARK_6_FOLLOWUP>>/);

    const ps = textOf(await cageCl.callTool({ name: 'project_status', arguments: {} }));
    assert.match(ps, /^Project: alpha/);
    assert.match(ps, /Host Codex: available/);
    assert.match(ps, /Host Antigravity: CLI available \(non-Claude models only\)/);

    const tl = textOf(await cageCl.callTool({ name: 'task_list', arguments: {} }));
    assert.match(tl, new RegExp(id5));
    assert.match(tl, new RegExp(id6));
    assert.doesNotMatch(tl, new RegExp(id3), 'task_list must not expose tasks from Mac Codex');

    assert.equal(countLines(trapLog), 0, 'native host Claude trap count must remain 0');
  } finally {
    await cx.close();
    await ag.close();
    await cageCl.close();
  }
});

test('Gate 2b (6-way communication regression in native mode): all 6 directions work with 0 Cage calls', async () => {
  const sb = makeSandbox('gate2-native6');
  const cageTrapLog = path.join(sb.home, 'cage-trap.log');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: FAKE_CLAUDE,
    DUET_CAGE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: cageTrapLog,
  });
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native').code, 0);
  assert.equal(cli(env, 'model', '--for', 'codex', 'default').code, 0);
  assert.equal(cli(env, 'model', '--for', 'antigravity', 'agy-model-a-low').code, 0);
  assert.equal(cli(env, 'model', '--for', 'claude', 'sonnet', '--via', 'native').code, 0);

  const cx = await mcpClient(env, ['mcp', '--as', 'codex']);
  const ag = await mcpClient(env, ['mcp', '--as', 'antigravity']);
  const cl = await mcpClient(env, ['mcp', '--as', 'claude']);
  try {
    assert.match(textOf(await cx.callTool({ name: 'ask_antigravity', arguments: { prompt: 'N1', cwd: sb.proj, wait_seconds: 20 } })), /N1/);
    assert.match(textOf(await ag.callTool({ name: 'ask_codex', arguments: { prompt: 'N2', cwd: sb.proj, wait_seconds: 20 } })), /N2/);
    assert.match(textOf(await cx.callTool({ name: 'ask_claude', arguments: { prompt: 'N3', cwd: sb.proj, wait_seconds: 20 } })), /N3/);
    assert.match(textOf(await ag.callTool({ name: 'ask_claude', arguments: { prompt: 'N4', cwd: sb.proj, wait_seconds: 20 } })), /N4/);
    assert.match(textOf(await cl.callTool({ name: 'ask_codex', arguments: { prompt: 'N5', cwd: sb.proj, wait_seconds: 20 } })), /N5/);
    assert.match(textOf(await cl.callTool({ name: 'ask_antigravity', arguments: { prompt: 'N6', cwd: sb.proj, wait_seconds: 20 } })), /N6/);
    assert.equal(countLines(cageTrapLog), 0, 'native mode must invoke Cage 0 times');
  } finally {
    await cx.close();
    await ag.close();
    await cl.close();
  }
});

// =========================================================================================
// 4. Gate 3: Boundaries, switching, quota isolation, privilege escalation & anti-recursion
// =========================================================================================

test('Gate 3a: runtime switching blocks cross-environment follow-ups and separates quotas', () => {
  const sb = makeSandbox('gate3-switch');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: FAKE_CLAUDE,
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
  });

  // Start in native mode, run a task and record native quota near limit (95%).
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native').code, 0);
  const nat = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Native CQUOTA95');
  assert.equal(nat.code, 0, nat.out);
  const natId = nat.out.match(/Task (t_[0-9a-f]+)/)[1];

  // Switch to Cage requires --yes in non-TTY.
  assert.equal(cli(env, 'claude-runtime', 'cage').code, 1);
  assert.equal(cli(env, 'claude-runtime', 'cage', '--yes').code, 0);

  // Follow-up from native task inside Cage MUST be rejected!
  const cross1 = cli(env, 'followup', natId, 'Cannot resume native in Cage');
  assert.equal(cross1.code, 1);
  assert.match(cross1.out, /cannot be resumed inside Cage/i);

  // Native quota (95%) must NOT block Cage!
  const cageRun = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Cage fresh quota');
  assert.equal(cageRun.code, 0, cageRun.out);
  const cageId = cageRun.out.match(/Task (t_[0-9a-f]+)/)[1];

  // Switch back to native and verify Cage task cannot be followed up in native!
  assert.equal(cli(env, 'claude-runtime', 'native', '--yes').code, 0);
  const cross2 = cli(env, 'followup', cageId, 'Cannot resume Cage in native');
  assert.equal(cross2.code, 1);
  assert.match(cross2.out, /cannot be resumed in native Claude Code/i);
});

test('Gate 3b: Cage pre-flight refuses closed/locked/offline, unshared/symlink escape, multi-account ambiguity, account change, unbind, and isolate', () => {
  const sb = makeSandbox('gate3-bounds');
  const trapLog = path.join(sb.home, 'bounds-trap.log');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: trapLog,
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
  });
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage').code, 0);

  // 1. isolate: true to Cage Claude is explicitly refused (never downgraded to allow_edits).
  const iso = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--isolate', 'Write something');
  assert.equal(iso.code, 1);
  assert.match(iso.out, /Isolated git worktrees.*not yet enabled for Cage/);

  // 2. Unshared directory refused.
  const unsh = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.unshared, 'Sneak outside');
  assert.equal(unsh.code, 1);
  assert.match(unsh.out, /not inside any authorized shared project/);

  // 3. Symlink inside authorized project pointing outside refused.
  const sym = path.join(sb.proj, 'escape-link');
  fs.symlinkSync(sb.unshared, sym, process.platform === 'win32' ? 'junction' : 'dir');
  const esc = cli(env, 'delegate', '--to', 'claude', '--cwd', sym, 'Symlink escape');
  assert.equal(esc.code, 1);
  assert.match(esc.out, /not inside any authorized shared project/);

  // 4. Cage locked refused, while Mac Codex <-> Antigravity still works!
  sb.writeCageState({ version: '0.2.8', ready: false, vm_running: true, account_locked: true, projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj] }], accounts: [] });
  assert.match(cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'locked').out, /locked/i);
  assert.equal(cli(env, 'delegate', '--to', 'codex', '--cwd', sb.proj, '--wait', '20', 'HOST_OK_WHILE_LOCKED').code, 0);

  // 5. Cage unreachable / stopped refused.
  sb.writeCageState({ version: '0.2.8', unreachable: true, ready: false, vm_running: false, projects: [], accounts: [] });
  assert.equal(cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'stopped').code, 1);

  // 6. Cage network paused refused.
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: false, network_paused: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj] }],
    accounts: [{ id: 'acct-1', name: 'work', status: 'ready', enabled: true }],
  });
  assert.match(cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'paused').out, /network/i);

  // 7. Multiple enabled Cage accounts without pinned account -> refuses to guess.
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj] }],
    accounts: [{ id: 'acct-1', name: 'work', status: 'ready', enabled: true }, { id: 'acct-2', name: 'personal', status: 'ready', enabled: true }],
  });
  const multi = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'ambiguous acct');
  assert.equal(multi.code, 1);
  assert.match(multi.out, /Multiple Cage Claude accounts/);

  // Pin account "work", run a task, then switch configured account to "personal" -> follow-up rejected!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'work', '--yes').code, 0);
  const okRun = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Pinned work');
  assert.equal(okRun.code, 0, okRun.out);
  const okId = okRun.out.match(/Task (t_[0-9a-f]+)/)[1];

  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'personal', '--yes').code, 0);
  const acctChanged = cli(env, 'followup', okId, 'Follow up after account switch');
  assert.equal(acctChanged.code, 1);
  assert.match(acctChanged.out, /configured Cage account.*does not resolve to the original stable account ID/i);

  // Switch back to work, unbind project in Cage -> follow-up rejected!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'work', '--yes').code, 0);
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [],
    accounts: [{ id: 'acct-1', name: 'work', status: 'ready', enabled: true }],
  });
  const unbound = cli(env, 'followup', okId, 'Follow up after unbind');
  assert.equal(unbound.code, 1);
  assert.match(unbound.out, /not inside any authorized shared project/i);

  assert.equal(countLines(trapLog), 0, 'no error path may ever fall back to native Claude');
});

test('Gate 3c: cage-mcp enforces allowlist, path boundaries, task ownership, read-only, and server-side anti-recursion', async () => {
  const sb = makeSandbox('gate3-cagemcp');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: path.join(sb.home, 'mcp-trap.log'),
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
  });
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage', '--install-cage-plugin').code, 0);

  // Create a foreign task belonging to Mac Codex and another project.
  const hostTask = cli(env, 'delegate', '--to', 'codex', '--cwd', sb.otherProj, '--wait', '20', 'FOREIGN_HOST_TASK');
  const foreignId = hostTask.out.match(/Task (t_[0-9a-f]+)/)[1];

  // Unexpanded ${PROJECT_DIR} fails to start.
  const badStart = cli(env, 'cage-mcp', '--project-dir', '${PROJECT_DIR}');
  assert.equal(badStart.code, 1);

  const client = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);
  try {
    // Verify strict tool allowlist.
    const tools = (await client.listTools()).tools.map((t) => t.name).sort();
    assert.deepEqual(tools, ['ask_antigravity', 'ask_codex', 'project_status', 'task_cancel', 'task_followup', 'task_list', 'task_wait']);

    // Cage 0.2.8 leaves out a whole plugin if a tool names Cage or where it runs (its CheckWording).
    for (const t of (await client.listTools()).tools) {
      const shown = [t.name, t.title, t.description, t.annotations?.title, JSON.stringify(t.inputSchema), JSON.stringify(t.outputSchema)].join(' ').toLowerCase();
      const words = shown.split(/[^a-z0-9\u0080-\uffff]+/);
      const refused = ['cage', 'guest', 'vm'].find((w) => words.includes(w)) || ['virtual machine', '虚拟机', '客机'].find((w) => shown.includes(w));
      assert.equal(refused, undefined, `Cage would refuse the plugin: ${t.name} mentions "${refused}"`);
    }

    // Path escapes rejected: absolute path, `..`, symlink outside project.
    const symOut = path.join(sb.proj, 'bad-sym');
    fs.symlinkSync(sb.unshared, symOut, process.platform === 'win32' ? 'junction' : 'dir');
    for (const badCwd of [sb.unshared, '/etc', '../private', 'bad-sym']) {
      const r = await client.callTool({ name: 'ask_codex', arguments: { prompt: 'x', cwd: badCwd } });
      assert.ok(r.isError, `cwd=${badCwd} must be rejected`);
    }

    // Privilege escalation rejected: allow_edits, isolate, check, user_approval, resume_after_reset.
    for (const extra of [
      { allow_edits: true },
      { isolate: true },
      { check: 'npm test' },
      { user_approval: 'fake ok' },
      { resume_after_reset: true },
    ]) {
      const r = await client.callTool({ name: 'ask_codex', arguments: { prompt: 'escalate', ...extra } });
      assert.ok(r.isError, `privileged arg ${JSON.stringify(extra)} must be rejected`);
    }

    // Cross-project / foreign task access rejected on wait, followup, and cancel.
    for (const call of [
      { name: 'task_wait', arguments: { task_id: foreignId, wait_seconds: 0 } },
      { name: 'task_followup', arguments: { task_id: foreignId, prompt: 'hijack' } },
      { name: 'task_cancel', arguments: { task_id: foreignId } },
    ]) {
      const r = await client.callTool(call);
      assert.ok(r.isError);
      assert.match(textOf(r), /not accessible from this Cage project/);
    }

    // Server-side anti-recursion: start a Duet-delegated Cage task (CAGE_SLOW) in this project.
    // Even though cage-mcp itself has NO DUET_DELEGATED env var, reverse delegation is blocked!
    const delegated = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'CAGE_SLOW');
    assert.equal(delegated.code, 0, delegated.out);
    const delId = delegated.out.match(/Started (t_[0-9a-f]+)/)[1];
    const activeLock = path.join(sb.home, '.duet', 'cage-active', `${delId}.json`);
    assert.ok(await waitUntil(() => fs.existsSync(activeLock)), 'active Cage run lock file was not created in time');

    const blocked = await client.callTool({ name: 'ask_codex', arguments: { prompt: 'recursive bounce' } });
    assert.ok(blocked.isError, 'reverse delegation must be blocked while delegated Cage task is running');
    assert.match(textOf(blocked), /Reverse delegation is blocked/);

    // Cancel delegated task -> user-initiated reverse delegation works again!
    cli(env, 'cancel', delId);
    assert.ok(await waitUntil(() => !fs.existsSync(activeLock)), 'active Cage run lock file did not clear after cancel');
    const resumed = await client.callTool({ name: 'ask_codex', arguments: { prompt: 'USER_AFTER_DELEGATED', wait_seconds: 20 } });
    assert.ok(!resumed.isError, textOf(resumed));
    assert.match(textOf(resumed), /USER_AFTER_DELEGATED/);

    // Revoke project in Cage -> stale cage-mcp binding refuses subsequent calls!
    sb.writeCageState({ version: '0.2.8', ready: true, vm_running: true, network_open: true, projects: [], accounts: [{ id: 'acct-1', name: 'work', status: 'ready', enabled: true }] });
    const stale = await client.callTool({ name: 'ask_codex', arguments: { prompt: 'after unbind' } });
    assert.ok(stale.isError);
    assert.match(textOf(stale), /no longer an authorized mounted project/);
  } finally {
    await client.close();
  }
});

test('running MCP shim reloads tools automatically when Claude runtime changes in state.json', async () => {
  const sb = makeSandbox('shim-reload');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: path.join(sb.home, 'no-claude'),
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
  });
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage').code, 0);

  const client = new Client({ name: 'shim-test', version: '0' });
  let listChanged = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, async () => { listChanged += 1; });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [CLI, 'mcp', '--as', 'codex'], env, stderr: 'pipe' }));
  try {
    const before = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(before.includes('ask_claude'));

    // Switch Claude runtime to off while the shim stays running.
    await new Promise((r) => setTimeout(r, 50));
    assert.equal(cli(env, 'claude-runtime', 'off', '--yes').code, 0);

    // Next call refreshes tool list and emits tools/list_changed.
    await client.callTool({ name: 'task_list', arguments: {} });
    await new Promise((r) => setTimeout(r, 200));
    const afterTools = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(!afterTools.includes('ask_claude'), 'ask_claude disappears after switching to off');
    assert.ok(listChanged >= 1, 'shim notified client of tool list change');
  } finally {
    await client.close();
  }
});


// =========================================================================================
// 5. Rework regressions (Items 1, 2, 3, and 4 from revised review)
// =========================================================================================

test('Rework 1: Cage host MCP shares project-level viewing across sessions while separating mutation auth and enforcing revocation/rebind', async () => {
  const sb = makeSandbox('rework1-shared');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: path.join(sb.home, 'rework1-trap.log'),
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
  });

  // Authorize TWO distinct projects (alpha and beta) and two accounts so we can test cross-project
  // isolation and account switching cleanly.
  sb.writeCageState({
    version: '0.2.8',
    ready: true,
    vm_running: true,
    network_open: true,
    projects: [
      { id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true },
      { id: 'p-beta', name: 'beta', folders: [sb.otherProj], mounted: true },
    ],
    accounts: [
      { id: 'acct-1', number: '01', name: 'work', status: 'ready', enabled: true, is_default: true },
      { id: 'acct-2', number: '02', name: 'alt', status: 'ready', enabled: true },
    ],
    default_account: 'work',
  });

  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage', '--cage-account', 'acct-1', '--install-cage-plugin').code, 0);
  assert.equal(cli(env, 'model', '--for', 'codex', 'default').code, 0);

  let winA = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);
  const winB = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);
  const winC = await mcpClient(env, ['cage-mcp', '--project-dir', sb.otherProj]);
  let winA2 = null;
  let winRebound = null;
  let slowRevId = null;

  try {
    // 1. A starts a task; B (separate process/session in same project) lists, inspects status, waits, and reads FULL body.
    const aStart = textOf(await winA.callTool({ name: 'ask_codex', arguments: { prompt: 'UNIQUE_MARKER_A_TO_B', wait_seconds: 0 } }));
    const idA = aStart.match(/Task (t_[0-9a-f]+)/)[1];
    const tokenA = aStart.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];

    const listB = textOf(await winB.callTool({ name: 'task_list', arguments: {} }));
    assert.match(listB, new RegExp(idA), 'window B must see window A task in same-project task_list');
    assert.doesNotMatch(listB, /ct_[0-9a-f]+/, 'task_list must never expose control_token');

    const waitB = await winB.callTool({ name: 'task_wait', arguments: { task_id: idA, wait_seconds: 20 } });
    assert.ok(!waitB.isError, textOf(waitB));
    assert.match(textOf(waitB), /PROMPT<<UNIQUE_MARKER_A_TO_B>>/, 'window B must read full result body');
    assert.doesNotMatch(textOf(waitB), /ct_[0-9a-f]+/, 'task_wait must never expose control_token');

    // 2. Swap A and B: B creates a task; A lists and reads FULL body via task_wait.
    const bStart = textOf(await winB.callTool({ name: 'ask_codex', arguments: { prompt: 'UNIQUE_MARKER_B_TO_A', wait_seconds: 20 } }));
    const idB = bStart.match(/Task (t_[0-9a-f]+)/)[1];
    const tokenB = bStart.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];

    const listA = textOf(await winA.callTool({ name: 'task_list', arguments: {} }));
    assert.match(listA, new RegExp(idB), 'window A must see window B task');
    const waitA = await winA.callTool({ name: 'task_wait', arguments: { task_id: idB, wait_seconds: 20 } });
    assert.ok(!waitA.isError, textOf(waitA));
    assert.match(textOf(waitA), /PROMPT<<UNIQUE_MARKER_B_TO_A>>/);

    // 3. Unauthorized mutations are rejected:
    //    - B without control_token, with wrong token, and with B's own tokenB cannot follow up on A's task.
    for (const badToken of [undefined, 'ct_00000000000000000000000000000000', tokenB]) {
      const args = badToken === undefined
        ? { task_id: idA, prompt: 'unauthorized follow-up' }
        : { task_id: idA, prompt: 'unauthorized follow-up', control_token: badToken };
      const r = await winB.callTool({ name: 'task_followup', arguments: args });
      assert.ok(r.isError, `task_followup with control_token=${badToken} must fail`);
      assert.match(textOf(r), /control_token/i);
    }
    //    - Even A itself (same host plugin process!) cannot mutate without passing control_token.
    const sameProcNoTok = await winA.callTool({ name: 'task_followup', arguments: { task_id: idA, prompt: 'missing token same proc' } });
    assert.ok(sameProcNoTok.isError, 'process identity alone must NOT authorize mutation');
    assert.match(textOf(sameProcNoTok), /control_token/i);

    //    - Authorized originator (A with tokenA) succeeds on follow-up!
    const okFu = await winA.callTool({ name: 'task_followup', arguments: { task_id: idA, prompt: 'ORIGINATOR_FOLLOWUP_OK', control_token: tokenA, wait_seconds: 20 } });
    assert.ok(!okFu.isError, textOf(okFu));
    assert.match(textOf(okFu), /PROMPT<<ORIGINATOR_FOLLOWUP_OK>>/);

    //    - Unauthorized cancel rejected vs originator cancel allowed.
    const slowA = textOf(await winA.callTool({ name: 'ask_codex', arguments: { prompt: 'SLOW auth cancel check', wait_seconds: 0 } }));
    const slowAId = slowA.match(/Task (t_[0-9a-f]+)/)[1];
    const slowATok = slowA.match(/Control token[^:]*:\s*(ct_[0-9a-f]+)/)[1];

    // project_status on B sees the open task count from A!
    const statusB = textOf(await winB.callTool({ name: 'project_status', arguments: {} }));
    assert.match(statusB, /Open tasks in this project: [1-9]/);

    const badCancelB = await winB.callTool({ name: 'task_cancel', arguments: { task_id: slowAId } });
    assert.ok(badCancelB.isError, 'B without token must not cancel A task');
    const badCancelWrong = await winB.callTool({ name: 'task_cancel', arguments: { task_id: slowAId, control_token: tokenB } });
    assert.ok(badCancelWrong.isError, 'B with another task token must not cancel A task');
    const badCancelSameProc = await winA.callTool({ name: 'task_cancel', arguments: { task_id: slowAId } });
    assert.ok(badCancelSameProc.isError, 'same process without token must not cancel');
    const okCancel = await winA.callTool({ name: 'task_cancel', arguments: { task_id: slowAId, control_token: slowATok } });
    assert.ok(!okCancel.isError, textOf(okCancel));
    assert.match(textOf(okCancel), /CANCELLED/);

    // 4. Close A and reopen a fresh session A2 on same project -> still sees historical tasks & full body!
    await winA.close();
    winA = null;
    winA2 = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);
    const listA2 = textOf(await winA2.callTool({ name: 'task_list', arguments: {} }));
    assert.match(listA2, new RegExp(idA));
    const waitA2 = await winA2.callTool({ name: 'task_wait', arguments: { task_id: idA, wait_seconds: 5 } });
    assert.ok(!waitA2.isError, textOf(waitA2));
    assert.match(textOf(waitA2), /PROMPT<<UNIQUE_MARKER_A_TO_B>>/);

    // 5. Different project C (beta) CANNOT see or read A's task even with known task_id & token!
    const listC = textOf(await winC.callTool({ name: 'task_list', arguments: {} }));
    assert.doesNotMatch(listC, new RegExp(idA));
    for (const call of [
      { name: 'task_wait', arguments: { task_id: idA, wait_seconds: 0 } },
      { name: 'task_followup', arguments: { task_id: idA, prompt: 'cross-proj', control_token: tokenA } },
      { name: 'task_cancel', arguments: { task_id: idA, control_token: tokenA } },
    ]) {
      const r = await winC.callTool(call);
      assert.ok(r.isError, `cross-project ${call.name} must be rejected`);
      assert.match(textOf(r), /not accessible from this Cage project/);
    }

    // 6. Switching configured Cage account does NOT break read-only viewing of historical project results,
    //    while continuing a Mac->Cage Claude task still enforces account binding!
    const macToCage = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'MAC_TO_CAGE_ACCT1');
    assert.equal(macToCage.code, 0, macToCage.out);
    const macToCageId = macToCage.out.match(/Task (t_[0-9a-f]+)/)[1];

    assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'acct-2', '--yes').code, 0);
    const viewAfterAcctSwitch = await winB.callTool({ name: 'task_wait', arguments: { task_id: idA, wait_seconds: 5 } });
    assert.ok(!viewAfterAcctSwitch.isError, textOf(viewAfterAcctSwitch));
    assert.match(textOf(viewAfterAcctSwitch), /UNIQUE_MARKER_A_TO_B/);

    const fuWrongAcct = cli(env, 'followup', macToCageId, 'must still reject old account');
    assert.equal(fuWrongAcct.code, 1);
    assert.match(fuWrongAcct.out, /original stable account ID/i);

    // 7. Post-wait revocation: start SLOW task in A2, wait in B, revoke project mid-wait -> B must NOT receive result!
    const slowRev = textOf(await winA2.callTool({ name: 'ask_codex', arguments: { prompt: 'SLOW SECRET_POST_REVOKE', wait_seconds: 0 } }));
    slowRevId = slowRev.match(/Task (t_[0-9a-f]+)/)[1];
    const waitPromise = winB.callTool({ name: 'task_wait', arguments: { task_id: slowRevId, wait_seconds: 15 } });
    await new Promise((r) => setTimeout(r, 400));
    sb.writeCageState({
      version: '0.2.8', ready: true, vm_running: true, network_open: true,
      projects: [{ id: 'p-beta', name: 'beta', folders: [sb.otherProj], mounted: true }],
      accounts: [{ id: 'acct-1', number: '01', name: 'work', status: 'ready', enabled: true }, { id: 'acct-2', number: '02', name: 'alt', status: 'ready', enabled: true }],
    });
    const postRevoke = await waitPromise;
    assert.ok(postRevoke.isError, 'task_wait must fail closed if project authorization was revoked while waiting');
    assert.match(textOf(postRevoke), /no longer an authorized mounted project/i);
    assert.doesNotMatch(textOf(postRevoke), /SECRET_POST_REVOKE/);

    // 8. Same-path project rebind (same path sb.proj, new projectId p-alpha-v2):
    //    both old session (winB) and fresh session (winRebound) cannot read or mutate old p-alpha tasks!
    sb.writeCageState({
      version: '0.2.8', ready: true, vm_running: true, network_open: true,
      projects: [
        { id: 'p-alpha-v2', name: 'alpha', folders: [sb.proj], mounted: true },
        { id: 'p-beta', name: 'beta', folders: [sb.otherProj], mounted: true },
      ],
      accounts: [{ id: 'acct-1', number: '01', name: 'work', status: 'ready', enabled: true }, { id: 'acct-2', number: '02', name: 'alt', status: 'ready', enabled: true }],
    });
    const oldWinAfterRebind = await winB.callTool({ name: 'task_list', arguments: {} });
    assert.ok(oldWinAfterRebind.isError, 'existing session must fail closed when same path is rebound to a new projectId');
    assert.match(textOf(oldWinAfterRebind), /rebound to a different Cage project identity/i);

    winRebound = await mcpClient(env, ['cage-mcp', '--project-dir', sb.proj]);
    const listRebound = textOf(await winRebound.callTool({ name: 'task_list', arguments: {} }));
    assert.doesNotMatch(listRebound, new RegExp(idA), 'rebound project must not expose tasks from old projectId');
    const waitRebound = await winRebound.callTool({ name: 'task_wait', arguments: { task_id: idA, wait_seconds: 0 } });
    assert.ok(waitRebound.isError);
    assert.match(textOf(waitRebound), /not accessible from this Cage project/);
  } finally {
    if (slowRevId) cli(env, 'cancel', slowRevId);
    await winA?.close();
    await winB?.close();
    await winC?.close();
    await winA2?.close();
    await winRebound?.close();
  }
});

test('Rework 2: Cage pins immutable env/project/account IDs across launch, rename, swap, rebind, queued resume, and quota cache', () => {
  const sb = makeSandbox('rework2-binding');
  const cageLog = path.join(sb.home, 'cage-calls.log');
  const profile1 = path.join(sb.home, 'cage-prof-1', 'config.json');
  const profile2 = path.join(sb.home, 'cage-prof-2', 'config.json');
  fs.mkdirSync(path.dirname(profile1), { recursive: true });
  fs.mkdirSync(path.dirname(profile2), { recursive: true });
  fs.writeFileSync(profile1, '{}\n');
  fs.writeFileSync(profile2, '{}\n');

  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-A', number: '01', name: 'work', status: 'ready', enabled: true, is_default: true },
      { id: 'acct-B', number: '02', name: 'backup', status: 'ready', enabled: true },
    ],
  });

  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: path.join(sb.home, 'rework2-trap.log'),
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
    FAKE_CAGE_LOG: cageLog,
  });

  // First run picks by number ("01") in profile1 -> must launch using stable ID "acct-A"!
  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage', '--cage-account', '01', '--cage-profile', profile1).code, 0);
  const first = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'BIND_INIT');
  assert.equal(first.code, 0, first.out);
  assert.match(first.out, /FAKE CAGE account=acct-A/);
  const taskId = first.out.match(/Task (t_[0-9a-f]+)/)[1];

  const runCalls = () => fs.readFileSync(cageLog, 'utf8').trim().split('\n').filter(Boolean)
    .map((l) => JSON.parse(l))
    .filter((e) => e.args[0] === 'account' && e.args[1] === 'run');
  assert.equal(runCalls().at(-1).args[2], 'acct-A', 'launch must pass immutable stable accountId to cage account run');

  // 1. Same stable ID renamed ("work" -> "work-renamed"): follow-up SUCCEEDS and still targets acct-A!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-A', number: '01', name: 'work-renamed', status: 'ready', enabled: true },
      { id: 'acct-B', number: '02', name: 'backup', status: 'ready', enabled: true },
    ],
  });
  const renamedFu = cli(env, 'followup', taskId, '--wait', '20', 'SAME_ID_RENAMED');
  assert.equal(renamedFu.code, 0, renamedFu.out);
  assert.match(renamedFu.out, /FAKE CAGE account=acct-A/);
  assert.match(renamedFu.out, /resume=cage-sess-acct-A/);
  assert.equal(runCalls().at(-1).args[2], 'acct-A');
  const callsBeforeSwap = runCalls().length;

  // 2. Same-name account swap: replace acct-A with acct-C keeping visible name "work" & number "01" -> REJECTED!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-C', number: '01', name: 'work', status: 'ready', enabled: true },
      { id: 'acct-B', number: '02', name: 'backup', status: 'ready', enabled: true },
    ],
  });
  const swapped = cli(env, 'followup', taskId, 'SHOULD_NOT_HIJACK');
  assert.equal(swapped.code, 1);
  assert.match(swapped.out, /original Cage account \(stable ID "acct-A"\) is no longer present/i);
  assert.equal(runCalls().length, callsBeforeSwap, 'same-name swap must never invoke cage account run');

  // 3. Same-path project rebind (p-alpha -> p-alpha-rebound at exact same host path) -> REJECTED!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha-rebound', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [{ id: 'acct-A', number: '01', name: 'work', status: 'ready', enabled: true }],
  });
  const projRebind = cli(env, 'followup', taskId, 'SHOULD_REJECT_REBIND');
  assert.equal(projRebind.code, 1);
  assert.match(projRebind.out, /project binding changed/i);

  // 4. Different Cage environment/profile (profile2) even with identical projectId & accountId -> REJECTED!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [{ id: 'acct-A', number: '01', name: 'work', status: 'ready', enabled: true }],
  });
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-profile', profile2, '--cage-account', '01', '--yes').code, 0);
  const envSwitch = cli(env, 'followup', taskId, 'SHOULD_REJECT_PROFILE');
  assert.equal(envSwitch.code, 1);
  assert.match(envSwitch.out, /configured Cage environment changed|environment\/profile no longer matches/i);

  // 5. Quota cache separates BOTH Cage environment (envKey) AND account (accountId)!
  //    Exhaust acct-A in profile1 (95%); verify acct-B in profile1 AND acct-A in profile2 are BOTH unaffected!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-profile', profile1, '--cage-account', 'acct-A', '--yes').code, 0);
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-A', number: '01', name: 'work', status: 'ready', enabled: true },
      { id: 'acct-B', number: '02', name: 'backup', status: 'ready', enabled: true },
    ],
  });
  const qHit = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Profile1 acct-A CQUOTA95');
  assert.equal(qHit.code, 0, qHit.out);

  // An agent (not user) delegating to profile1/acct-A is stopped by quota,
  // while profile1/acct-B and profile2/acct-A have separate quota keys!
  const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
  const tOrig = db.getTask(taskId);
  const scopeP1A = tOrig.meta.cage.quotaScope;
  assert.match(scopeP1A, /^cage:[0-9a-f]{12}:acct-a$/);
  const prefKeyP1A = `quota.claude.cage.${scopeP1A.replace(/^cage:/, '').replace(/:/g, '.')}`;
  assert.ok(db.getPref(prefKeyP1A)?.windows?.some((w) => w.usedPercent === 95), 'profile1 acct-A quota stored under envKey+accountId');

  // Switch to profile2 with SAME accountId acct-A -> different envKey -> NOT blocked!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-profile', profile2, '--cage-account', 'acct-A', '--yes').code, 0);
  const p2Run = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Profile2 acct-A fresh');
  assert.equal(p2Run.code, 0, p2Run.out);
  const p2Task = db.getTask(p2Run.out.match(/Task (t_[0-9a-f]+)/)[1]);
  assert.notEqual(p2Task.meta.cage.envKey, tOrig.meta.cage.envKey);
  assert.notEqual(p2Task.meta.cage.quotaScope, scopeP1A);

  // Switch back to profile1 acct-B -> same envKey, different accountId -> different quotaScope!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-profile', profile1, '--cage-account', 'acct-B', '--yes').code, 0);
  const p1BRun = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'Profile1 acct-B fresh');
  assert.equal(p1BRun.code, 0, p1BRun.out);
  const p1BTask = db.getTask(p1BRun.out.match(/Task (t_[0-9a-f]+)/)[1]);
  assert.equal(p1BTask.meta.cage.envKey, tOrig.meta.cage.envKey);
  assert.notEqual(p1BTask.meta.cage.quotaScope, scopeP1A);

  // 6. Queued resume_after_reset re-check: create a queued task bound to acct-A, swap acct-A -> acct-C
  //    keeping name "work" before start_at fires -> runner fails without invoking cage account run!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-profile', profile1, '--cage-account', 'work', '--yes').code, 0);
  const queued = db.createTask({
    from: 'codex',
    to: 'claude',
    title: 'Queued resume_after_reset test',
    prompt: 'QUEUED_AFTER_RESET',
    cwd: sb.proj,
    options: { backend: 'cage', start_at: Date.now() + 250 },
  });
  db.updateTask(queued.id, { status: 'running', meta: { backend: 'cage', cage: tOrig.meta.cage } });
  const callsBeforeQueued = runCalls().length;

  // Swap acct-A -> acct-C with same visible name "work" BEFORE the queued runner executes.
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [{ id: 'acct-C', number: '01', name: 'work', status: 'ready', enabled: true }],
  });
  const qRun = cli(env, '_run-claude', queued.id);
  assert.notEqual(qRun.code, 0, 'queued runner must fail when accountId changed before start_at');
  const qAfter = db.getTask(queued.id);
  assert.equal(qAfter.status, 'failed');
  assert.match(qAfter.error, /original Cage account \(stable ID "acct-A"\) is no longer present/i);
  assert.equal(runCalls().length, callsBeforeQueued, 'queued task must not execute cage account run after swap');

  // 7. Legacy Cage task missing immutable metadata (no projectId/accountId/envKey) -> follow-up rejected without guessing!
  const legacyCage = db.createTask({
    from: 'codex',
    to: 'claude',
    title: 'Legacy incomplete cage task',
    prompt: 'legacy',
    cwd: sb.proj,
    options: { backend: 'cage' },
  });
  db.updateTask(legacyCage.id, {
    status: 'done',
    external_id: 'cage-sess-old',
    meta: { backend: 'cage', cage: { projectRoot: sb.proj, accountName: 'work' } },
  });
  db.close();
  const legFu = cli(env, 'followup', legacyCage.id, 'should not guess');
  assert.equal(legFu.code, 1);
  assert.match(legFu.out, /binding metadata.*missing/i);
});

test('Rework 3: Cage separates auto-allocation from manual selectability and rejects code_unlinked, unknown status, and conflicts', () => {
  const sb = makeSandbox('rework3-accounts');
  const trapLog = path.join(sb.home, 'rework3-trap.log');
  const cageLog = path.join(sb.home, 'rework3-cage.log');
  const env = makeEnv(sb.home, {
    DUET_CLAUDE_BIN: TRAP_BIN,
    DUET_TRAP_LOG: trapLog,
    DUET_CAGE_BIN: FAKE_CAGE,
    FAKE_CAGE_STATE: sb.cageStateFile,
    FAKE_CAGE_LOG: cageLog,
  });

  const runCalls = () => (fs.existsSync(cageLog)
    ? fs.readFileSync(cageLog, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)).filter((e) => e.args[0] === 'account' && e.args[1] === 'run')
    : []);

  assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'cage').code, 0);

  // Positive case: account is ready & linked to Claude Code, but excluded from auto-allocation (`enabled: false`).
  // -> Unpinned auto-allocation refuses to auto-pick it and explains manual-only account exists;
  // -> Explicit manual selection (`--cage-account manual`) SUCCEEDS!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-manual', number: '01', name: 'manual', status: 'ready', code_unlinked: false, enabled: false },
    ],
  });
  const unpinnedManual = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'should not auto-pick');
  assert.equal(unpinnedManual.code, 1);
  assert.match(unpinnedManual.out, /automatic allocation.*manual-only/i);
  assert.equal(runCalls().length, 0);

  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'manual', '--yes').code, 0);
  const pinnedManual = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'MANUAL_SELECT_OK');
  assert.equal(pinnedManual.code, 0, pinnedManual.out);
  assert.match(pinnedManual.out, /FAKE CAGE account=acct-manual/);
  assert.equal(runCalls().length, 1);

  // Negative case 1: `code_unlinked: true` MUST be rejected even when `status: "ready"` and `enabled: true`,
  // and must NOT fall back to another ready account or native Claude!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-unlinked', number: '01', name: 'unlinked', status: 'ready', code_unlinked: true, enabled: true },
      { id: 'acct-backup', number: '02', name: 'backup', status: 'ready', code_unlinked: false, enabled: true },
    ],
  });
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'unlinked', '--yes').code, 0);
  const unlinkedPinned = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'unlinked pinned');
  assert.equal(unlinkedPinned.code, 1);
  assert.match(unlinkedPinned.out, /code_unlinked/i);
  assert.equal(runCalls().length, 1, 'code_unlinked must not fall back to acct-backup');

  // Unpinned with only code_unlinked account -> also rejected!
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', '', '--yes').code, 0);
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [{ id: 'acct-unlinked', number: '01', name: 'unlinked', status: 'ready', code_unlinked: true, enabled: true }],
  });
  const unlinkedAuto = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'unlinked auto');
  assert.equal(unlinkedAuto.code, 1);
  assert.match(unlinkedAuto.out, /code_unlinked/i);

  // Negative case 2: missing status or unrecognized status must NOT default to ready!
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-nostatus', number: '01', name: 'nostatus', enabled: true },
      { id: 'acct-weird', number: '02', name: 'weird', status: 'mystery_pending_state', enabled: true },
    ],
  });
  const unknownAuto = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'unknown status');
  assert.equal(unknownAuto.code, 1);
  assert.match(unknownAuto.out, /status is unknown/i);

  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'nostatus', '--yes').code, 0);
  const unknownPinned = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'unknown pinned');
  assert.equal(unknownPinned.code, 1);
  assert.match(unknownPinned.out, /status is unknown/i);

  // Negative case 3: conflicting flags (logged_in=false with status=ready, or code_unlinked=true with code_linked=true).
  sb.writeCageState({
    version: '0.2.8', ready: true, vm_running: true, network_open: true,
    projects: [{ id: 'p-alpha', name: 'alpha', folders: [sb.proj], mounted: true }],
    accounts: [
      { id: 'acct-conflict1', number: '01', name: 'conf1', status: 'ready', logged_in: false, enabled: true },
      { id: 'acct-conflict2', number: '02', name: 'conf2', status: 'ready', code_unlinked: true, code_linked: true, enabled: true },
    ],
  });
  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'conf1', '--yes').code, 0);
  const conf1 = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'conflict 1');
  assert.equal(conf1.code, 1);
  assert.match(conf1.out, /conflicting login state/i);

  assert.equal(cli(env, 'claude-runtime', 'cage', '--cage-account', 'conf2', '--yes').code, 0);
  const conf2 = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'conflict 2');
  assert.equal(conf2.code, 1);
  assert.match(conf2.out, /conflicting Claude Code link flags/i);

  assert.equal(runCalls().length, 1, 'no rejected account case may launch Cage');
  assert.equal(countLines(trapLog), 0, 'no rejected account case may fall back to native Claude');
});

test('Rework 4: binary detection, legacy MCP traces, and explicit user choice are strictly separated (3 groups)', () => {
  // ---- Group A: Detected native binary only (no state.json, no Cage) ----
  // Detection is NOT consent: status, non-interactive install, install --agents ...,claude, and delegate
  // MUST execute the detected native `claude` 0 times!
  {
    const sb = makeSandbox('rework4-grpA');
    const trapLog = path.join(sb.home, 'grpA-trap.log');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: trapLog,
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });

    const st = cli(env, 'status');
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /not chosen|detection is not consent/i);

    const autoInstall = cli(env, 'install');
    assert.equal(autoInstall.code, 0, autoInstall.out);
    assert.match(autoInstall.out, /Setting duet up for: Codex, Antigravity/);
    assert.doesNotMatch(autoInstall.out, /Setting duet up for:.*Claude/);
    assert.match(autoInstall.out, /did not guess a Claude runtime/);

    const askClaudeInstall = cli(env, 'install', '--agents', 'codex,antigravity,claude');
    assert.equal(askClaudeInstall.code, 1);
    assert.match(askClaudeInstall.out, /explicit Claude runtime selection/i);

    const del = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'nope');
    assert.equal(del.code, 1);
    assert.match(del.out, /detection is not consent|no Claude Code runtime has been chosen/i);

    assert.equal(countLines(trapLog), 0, 'Group A: detected native claude binary must be invoked 0 times');
  }

  // ---- Group B: Legacy MCP registration trace only (claudeMcpAdded=true, no claudeCode.runtime) ----
  // B1: Legacy state with claudeMcpAdded=true and NO explicit model.claude preference -> pauses, 0 invocations!
  {
    const sb = makeSandbox('rework4-grpB1');
    const trapLog = path.join(sb.home, 'grpB1-trap.log');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.claude.json'), JSON.stringify({ mcpServers: { duet: { command: 'legacy' } } }));
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: true,
    }));
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: trapLog,
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });

    const st = cli(env, 'status');
    assert.equal(st.code, 0, st.out);
    assert.match(st.out, /unconfirmed/i);

    const ver = cli(env, 'verify');
    assert.equal(ver.code, 1);
    assert.match(ver.out, /Claude Code: runtime/);

    const del = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'must pause');
    assert.equal(del.code, 1);
    assert.match(del.out, /legacy Claude Code registration trace/i);

    // Codex <-> Antigravity keeps working!
    const hostOk = cli(env, 'delegate', '--to', 'codex', '--cwd', sb.proj, '--wait', '20', 'HOST_ALIVE_IN_LEGACY_PAUSE');
    assert.equal(hostOk.code, 0, hostOk.out);
    assert.match(hostOk.out, /HOST_ALIVE_IN_LEGACY_PAUSE/);

    // Uninstall while unconfirmed must NOT invoke native claude or delete ~/.claude.json!
    assert.equal(cli(env, 'uninstall').code, 0);
    assert.ok(fs.existsSync(path.join(sb.home, '.claude.json')));
    assert.equal(countLines(trapLog), 0, 'Group B1: legacy claudeMcpAdded trace must invoke native claude 0 times');
  }

  // B2: Legacy claudeMcpAdded=true + model.claude.via='claude-code' WITH Cage installed -> STILL pauses, 0 invocations of both!
  {
    const sb = makeSandbox('rework4-grpB2');
    const trapLog = path.join(sb.home, 'grpB2-trap.log');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: true,
    }));
    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    db.setPref('model.claude', { model: 'sonnet', effort: null, via: 'claude-code' });
    db.close();
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: TRAP_BIN,
      DUET_CAGE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: trapLog,
    });

    assert.equal(cli(env, 'status').code, 0);
    assert.equal(cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, 'must pause with cage present').code, 1);
    assert.equal(countLines(trapLog), 0, 'Group B2: legacy trace alongside Cage must execute neither native claude nor cage');
  }

  // B3 (control group): Save explicit Cage runtime on top of legacy state -> native claude invoked 0 times, Cage works!
  {
    const sb = makeSandbox('rework4-grpB3');
    const trapLog = path.join(sb.home, 'grpB3-trap.log');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: true,
    }));
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: trapLog,
      DUET_CAGE_BIN: FAKE_CAGE,
      FAKE_CAGE_STATE: sb.cageStateFile,
    });

    const sw = cli(env, 'claude-runtime', 'cage', '--yes');
    assert.equal(sw.code, 0, sw.out);
    assert.equal(cli(env, 'status').code, 0);
    const run = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'LEGACY_TO_CAGE_OK');
    assert.equal(run.code, 0, run.out);
    assert.match(run.out, /FAKE CAGE account=acct-1/);
    assert.equal(countLines(trapLog), 0, 'Group B3: explicit switch to Cage from legacy state must invoke native claude 0 times');
  }

  // ---- Group C: Explicit user choice & genuine native-only upgrade ----
  // C1: Explicit native choice -> runs native, Cage trap 0.
  {
    const sb = makeSandbox('rework4-grpC1');
    const cageTrap = path.join(sb.home, 'grpC1-cage-trap.log');
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: FAKE_CLAUDE,
      DUET_CAGE_BIN: TRAP_BIN,
      DUET_TRAP_LOG: cageTrap,
    });
    assert.equal(cli(env, 'install', '--agents', 'codex,antigravity,claude', '--claude-runtime', 'native').code, 0);
    const d = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'EXPLICIT_NATIVE_OK');
    assert.equal(d.code, 0, d.out);
    assert.match(d.out, /FAKE CLAUDE/);
    assert.equal(countLines(cageTrap), 0);
  }

  // C2: Genuine native-only legacy user (claudeMcpAdded + model.claude.via='claude-code', NO Cage) -> seamless upgrade!
  {
    const sb = makeSandbox('rework4-grpC2');
    fs.mkdirSync(path.join(sb.home, '.duet'), { recursive: true });
    fs.writeFileSync(path.join(sb.home, '.duet', 'state.json'), JSON.stringify({
      bridge: { codex: true, antigravity: true, claude: true },
      claudeMcpAdded: true,
    }));
    const db = new Hub(path.join(sb.home, '.duet', 'hub.db'));
    db.setPref('model.claude', { model: 'sonnet', effort: null, via: 'claude-code' });
    db.close();
    const env = makeEnv(sb.home, {
      DUET_CLAUDE_BIN: FAKE_CLAUDE,
      DUET_CAGE_BIN: path.join(sb.home, 'no-cage'),
    });
    const d = cli(env, 'delegate', '--to', 'claude', '--cwd', sb.proj, '--wait', '20', 'GENUINE_NATIVE_UPGRADE');
    assert.equal(d.code, 0, d.out);
    assert.match(d.out, /FAKE CLAUDE/);
  }
});
