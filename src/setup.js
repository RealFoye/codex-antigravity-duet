// Install / uninstall the bridge, and write synced config to disk.
// Everything here is regenerated from state.json, so re-running is always safe.
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, nodeBin, CLI_PATH, codexBin, which, spawnCmdSync, IS_WIN, replacePath } from './paths.js';
import { loadState, saveState } from './state.js';
import { writeManagedServers } from './codex-config.js';
import { spawnSync } from 'node:child_process';
import { AGENTS, PRETTY, peersOf, installedAgents, claudeBin, nativeClaudeExists, cageExists } from './agents.js';
import {
  resolveClaudePolicy,
  antigravityClaudeAllowed,
  updateClaudeRuntime,
  formatRuntimeChoicePrompt,
} from './claude-policy.js';
import { agyInstalled } from './agy.js';
import { inspectCagePlugin, installCagePlugin, removeCagePlugin } from './cage-plugin.js';

const PLUGIN_MARKER = '.duet-managed';
const SKILL_MARKER = '.duet-synced';
const MD_BEGIN = '<!-- >>> duet managed block: written by `duet install` / `duet sync`, removed by `duet uninstall` (do not edit inside) >>> -->';
const MD_BEGIN_RE = /<!-- >>> duet[^\n]*-->/;
const MD_END = '<!-- <<< duet <<< -->';
const RULE_CAP = 24 * 1024;
const NODE_ARGS = ['--disable-warning=ExperimentalWarning'];

export function bridgeCodexDef() {
  return {
    command: nodeBin(),
    args: [...NODE_ARGS, CLI_PATH, 'mcp', '--as', 'codex'],
    startup_timeout_sec: 20,
    tool_timeout_sec: 900,
    // Don't ask before every duet call; handed-over tasks are read-only unless the user asks for edits.
    default_tools_approval_mode: 'approve',
  };
}

export function bridgeAntigravityDef() {
  return {
    command: nodeBin(),
    args: [...NODE_ARGS, CLI_PATH, 'mcp', '--as', 'antigravity'],
    // Antigravity may start MCP servers with a thin PATH; pin the one duet was installed with.
    env: {
      PATH: process.env.PATH || '/usr/bin:/bin',
      ...(process.env.DUET_CODEX_BIN ? { DUET_CODEX_BIN: process.env.DUET_CODEX_BIN } : {}),
      ...(process.env.DUET_AGY_BIN ? { DUET_AGY_BIN: process.env.DUET_AGY_BIN } : {}),
      ...(process.env.DUET_CAGE_BIN ? { DUET_CAGE_BIN: process.env.DUET_CAGE_BIN } : {}),
      ...(process.env.CLAUDE_CAGE_CONFIG ? { CLAUDE_CAGE_CONFIG: process.env.CLAUDE_CAGE_CONFIG } : {}),
      ...(process.env.DUET_CODEX_MODEL ? { DUET_CODEX_MODEL: process.env.DUET_CODEX_MODEL } : {}),
      ...(process.env.DUET_AG_BACKEND ? { DUET_AG_BACKEND: process.env.DUET_AG_BACKEND } : {}),
      ...(process.env.DUET_CODEX_BACKEND ? { DUET_CODEX_BACKEND: process.env.DUET_CODEX_BACKEND } : {}),
    },
  };
}

// ---- the rules each agent gets: when and how to use duet, for the agents set up here ----------

const CLI_OF = { codex: 'the `codex` command-line tool (it may be outdated, and its result is not tracked)', antigravity: 'the `agy` CLI or the Antigravity app', claude: 'the `claude` CLI' };

function shownFor(peer, state) {
  if (peer === 'codex') {
    return 'The task appears as a thread in the Codex app, in the project of `cwd` (created if missing; later tasks there go on in the same thread), so the user can open it there, watch it and continue it. Tell the user so when you hand something over.';
  }
  if (peer === 'antigravity') {
    return 'When the Antigravity app is running, the task appears as a conversation in the app, in the project of `cwd` (created if missing; later tasks there go on in the same conversation). Tell the user so. (If the app is closed, it runs with the agy CLI and is not shown in the app.)';
  }
  const policy = resolveClaudePolicy(state, { checkPref: false });
  if (policy.effectiveRuntime === 'cage') {
    return 'Claude runs exclusively inside the isolated Claude Cage Linux environment for authorized shared projects. Never run host `claude` directly or substitute an Antigravity Claude model. If Cage is unavailable or the folder is not shared in Cage, report the reason to the user.';
  }
  if (antigravityClaudeAllowed(state)) {
    return 'Claude runs in native Claude Code (on the user\'s Claude plan) or, from Codex as an independent provider, as a Claude model inside Antigravity (on Antigravity\'s quota); the first `ask_claude` lets the user choose. A native Claude Code session can be opened with `claude --resume <id>`.';
  }
  return 'Claude runs in native Claude Code (on the user\'s Claude plan). A native Claude Code session can be opened with `claude --resume <id>`.';
}

const wrap = (text, indent = '  ') => {
  const out = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && (line + ' ' + word).length > 112) { out.push(line); line = indent + word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) out.push(line);
  return out.join('\n');
};

/** The rules for `me`, for the peers set up on this machine. */
export function ruleBody(me, peers, state = loadState()) {
  const P = (p) => PRETTY[p];
  const agClaudeOk = antigravityClaudeAllowed(state);
  const list = peers.length > 1 ? `${peers.slice(0, -1).map(P).join(', ')} and ${P(peers.at(-1))}` : P(peers[0]);
  const agFallbackHint = agClaudeOk ? ' (e.g. a Claude model when Gemini runs out)' : '';
  const bullets = [
    ...peers.map((p) => `- Whenever the user mentions ${P(p)} in any way ("让 ${P(p)}…", "问问 ${P(p)}", "交给 ${P(p)}", "let ${P(p)}…"), use \`ask_${p}\` with the project folder as \`cwd\`, then \`task_wait\` for the result. Do not run ${CLI_OF[p]} yourself. ${shownFor(p, state)}`),
    '- The other agent works read-only by default. Pass `allow_edits: true` only when the user asked for changes.',
    '- Write the prompt as a brief, since the other agent cannot see your conversation: the user\'s request in their own words, the goal, what not to touch, the acceptance criteria, and facts you have confirmed (no guesses).',
    '- When a command shows whether the work is right (`npm test`, `pytest`, `cargo test` …), pass it as `check`: duet runs it after the work is done and adds PASSED/FAILED with the output, so you review with evidence.',
    '- Models: the first `ask_<agent>` lists that agent\'s models and thinking levels instead of starting. Show them to the user, let the user choose, save it with `set_<agent>_model`, then ask again. When the user wants another model or thinking level later ("换成 …", "思考等级调高"), call `set_<agent>_model`; `<agent>_models` lists them.',
    '- To discuss or challenge an answer, use `task_followup` on the finished task: it continues the same session, so the other agent keeps its context. Report the outcome of the discussion to the user.',
    '- "It writes, you review" (让它写/改，你来审查): call `ask_<agent>` with `isolate: true`. The other agent works in a separate git worktree and the result includes the diff. Review it yourself; if it is not good, send concrete changes with `task_followup` (same worktree, it redoes it); repeat until it is good, then `task_apply` brings it into the project (or `task_discard` drops it). Tell the user what you accepted and why.',
    '- Waiting costs tokens: each `task_wait` call is a model turn. After handing a task over, run the await command the result gives you (`… duet.js await <id>`) in the background with your terminal tool, so you are told when it ends with no model calls in between; without background commands, use `task_wait` with a long `wait_seconds`.',
    '- Keep tasks in bounds: pass `allowed_paths` when only some files should change (changes outside them are listed in the result). A task stops by itself after 60 minutes (`timeout_minutes` changes it), after 20 quiet minutes, or when it runs the same command over and over; then tell the user and decide with them how to go on.',
    '- Results show the tokens each task used. When duet stops for a usage limit or quota, tell the user and ask: wait and continue by itself after the reset (`resume_after_reset: true` with their words as `user_approval`), another model, or do it yourself.',
    peers.includes('antigravity') || (me === 'codex' && peers.includes('claude') && agClaudeOk)
      ? `- Antigravity's quota is per model. When the chosen model has none left, duet uses the user's fallback model (\`set_antigravity_model\` with \`fallback\`${agFallbackHint}) or stops and lists the models that still have quota: tell the user and ask.`
      : '',
    '- Round limit: one conversation (a task and its follow-ups) may have a few rounds (5 by default). Then duet refuses more `task_followup`: stop, tell the user where things stand and why it has not converged, and ask whether to keep going. Only if the user says so, call `task_followup` with `user_approval` set to the user\'s words. Never start a new task to get around the limit.',
    '- If a prompt starts with `[duet task <id>]`, another agent handed that task to you: do it; your final message is returned automatically, so make it a complete report. Never hand such a task on.',
    '- `read_inbox` shows notes other agents left for you; `send_message` leaves one.',
  ].filter(Boolean).map((b) => wrap(b));
  return {
    title: `duet: ${list} bridge`,
    text: [`You are connected to ${list}, ${peers.length > 1 ? 'other coding agents' : 'another coding agent'} on this machine, through the duet MCP tools${me === 'antigravity' ? ' (server `duet_bridge`)' : ''}. The user does not need to say "duet".`, '', ...bullets].join('\n'),
  };
}

const agRule = (peers, state) => { const r = ruleBody('antigravity', peers, state); return `---\ntrigger: always_on\n---\n\n# ${r.title}\n\n${r.text}\n`; };
const codexRule = (peers, state) => { const r = ruleBody('codex', peers, state); return `## ${r.title}\n\n${r.text}`; };

// ---- small fs helpers ------------------------------------------------------

function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file + '.duet-tmp', content);
  replacePath(file + '.duet-tmp', file);
}

function copyDir(src, dest) {
  fs.cpSync(src, dest, {
    recursive: true,
    dereference: true,
    filter: (p) => !/(^|\/)(\.git|node_modules|\.DS_Store)$/.test(p),
  });
}

/** Antigravity drops skills whose frontmatter lacks `name` (matching the folder) or `description`. */
export function normalizeSkillFrontmatter(file, name) {
  let text = fs.readFileSync(file, 'utf8');
  const m = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  let front = m ? m[1] : '';
  const body = m ? text.slice(m[0].length) : text;
  if (/^name:/m.test(front)) front = front.replace(/^name:.*$/m, `name: ${name}`);
  else front = `name: ${name}\n${front}`;
  if (!/^description:\s*\S/m.test(front)) {
    const firstPara = body.split(/\n\s*\n/).map((p) => p.replace(/^#+\s*/gm, '').trim()).find(Boolean) || name;
    const desc = firstPara.replace(/\s+/g, ' ').slice(0, 300);
    front = front.replace(/^description:.*$/m, '').trim() + `\ndescription: ${JSON.stringify(desc)}`;
  }
  text = `---\n${front.trim()}\n---\n${body.startsWith('\n') ? '' : '\n'}${body}`;
  fs.writeFileSync(file, text);
}

export function stripMdBlock(text, beginRe = MD_BEGIN_RE, end = MD_END) {
  const m = text.match(beginRe);
  const b = m ? m.index : -1;
  const e = b < 0 ? -1 : text.indexOf(end, b);
  if (b < 0 || e < b) return text;
  const before = text.slice(0, b).replace(/\n+$/, '\n');
  const after = text.slice(e + end.length).replace(/^\n+/, '');
  return before + after;
}

function readIfExists(f) {
  try { return fs.readFileSync(f, 'utf8'); } catch { return null; }
}

// ---- Codex side --------------------------------------------------------------

function renderCodex(state, log) {
  const servers = {};
  if (state.bridge.codex) servers.duet = bridgeCodexDef();
  Object.assign(servers, state.sync.toCodex.servers);
  const names = Object.keys(servers);
  if (names.length || state.codexManagedNames.length) {
    const { backup } = writeManagedServers(servers, state.codexManagedNames);
    log(`Codex config: ${names.length ? `duet block now has ${names.join(', ')}` : 'duet block removed'}${backup ? ` (backup: ${backup})` : ''}`);
  }
  state.codexManagedNames = names;

  // Skills copied from Antigravity.
  const wanted = new Map(state.sync.toCodex.skills.map((s) => [s.name, s]));
  for (const name of state.codexSyncedSkills) {
    const dir = path.join(paths.codexSkills, name);
    if (!wanted.has(name) && fs.existsSync(path.join(dir, SKILL_MARKER))) {
      fs.rmSync(dir, { recursive: true, force: true });
      log(`Codex skills: removed ${name}`);
    }
  }
  const synced = [];
  for (const s of wanted.values()) {
    const dest = path.join(paths.codexSkills, s.name);
    if (fs.existsSync(dest) && !fs.existsSync(path.join(dest, SKILL_MARKER))) { log(`Codex skills: skipped ${s.name} (a skill with that name already exists)`); continue; }
    if (!fs.existsSync(s.src)) { log(`Codex skills: skipped ${s.name} (source ${s.src} is gone)`); continue; }
    fs.rmSync(dest, { recursive: true, force: true });
    copyDir(s.src, dest);
    fs.writeFileSync(path.join(dest, SKILL_MARKER), `Copied from ${s.src} by duet sync. Re-run \`duet sync --apply\` to refresh; \`duet uninstall\` removes it.\n`);
    synced.push(s.name);
  }
  if (synced.length) log(`Codex skills: copied ${synced.join(', ')}`);
  state.codexSyncedSkills = synced;

  // The bridge rule plus rules synced from Antigravity → one marked block in ~/.codex/AGENTS.md.
  const cur = readIfExists(paths.codexAgentsMd);
  const syncedRules = state.sync.toCodex.rules
    .map((r) => ({ ...r, text: readIfExists(r.src)?.trim() }))
    .filter((r) => r.text);
  const codexPeers = peersOf('codex', installedAgents(state), state);
  const parts = [
    ...(state.bridge.codex && codexPeers.length ? [codexRule(codexPeers, state)] : []),
    ...syncedRules.map((r) => `<!-- synced from ${r.src} -->\n${r.text}`),
  ];
  const base = cur === null ? '' : stripMdBlock(cur);
  if (parts.length) {
    if (cur === null) state.codexAgentsMdCreated = true;
    const next = `${base ? base.replace(/\n*$/, '\n\n') : ''}${MD_BEGIN}\n${parts.join('\n\n')}\n${MD_END}\n`;
    if (next !== cur) {
      writeFileAtomic(paths.codexAgentsMd, next);
      log(`Codex AGENTS.md: duet block has ${[state.bridge.codex && 'the bridge rule', syncedRules.length && `${syncedRules.length} rule file(s) from Antigravity`].filter(Boolean).join(' and ')}`);
    }
    state.codexAgentsMdManaged = true;
  } else if (state.codexAgentsMdManaged && cur !== null && base !== cur) {
    // Only remove a block this state wrote; a state that never wrote one leaves the file alone.
    if (state.codexAgentsMdCreated && !base.trim()) fs.rmSync(paths.codexAgentsMd, { force: true });
    else writeFileAtomic(paths.codexAgentsMd, base);
    log('Codex AGENTS.md: removed the duet block');
  }
  if (!parts.length) { state.codexAgentsMdManaged = false; state.codexAgentsMdCreated = false; }
}

// ---- Antigravity side -------------------------------------------------------

function renderAntigravity(state, log) {
  const dir = paths.agPluginDir;
  const s = state.sync.toAntigravity;
  const wanted = state.bridge.antigravity || Object.keys(s.servers).length || s.skills.length || s.rules.length;
  const exists = fs.existsSync(dir);
  if (exists && !fs.existsSync(path.join(dir, PLUGIN_MARKER))) {
    throw new Error(`${dir} exists but was not created by duet; move it away first.`);
  }
  if (!wanted) {
    // Only remove a plugin this state wrote (e.g. not when run with a fresh DUET_HOME).
    if (exists && state.agPluginWritten) { fs.rmSync(dir, { recursive: true, force: true }); log(`Antigravity: removed plugin ${dir}`); }
    state.agPluginWritten = false;
    return;
  }
  // Build in a temp dir, then swap, so Antigravity never sees a half-written plugin.
  const tmp = dir + '.duet-tmp';
  fs.rmSync(tmp, { recursive: true, force: true });
  ensureDir(tmp);
  fs.writeFileSync(path.join(tmp, PLUGIN_MARKER), 'This plugin is generated by duet. Edits are overwritten; run `duet uninstall` to remove it.\n');
  fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify({
    name: 'duet',
    displayName: 'Codex bridge (duet)',
    version: '0.9.0',
    description: 'Delegate tasks to and from OpenAI Codex and Claude Code, share a mailbox, and use MCP servers, skills and rules synced from Codex.',
  }, null, 2) + '\n');

  const mcpServers = {};
  if (state.bridge.antigravity) mcpServers.bridge = bridgeAntigravityDef();
  Object.assign(mcpServers, s.servers);
  if (Object.keys(mcpServers).length) fs.writeFileSync(path.join(tmp, 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2) + '\n');

  const agPeers = peersOf('antigravity', installedAgents(state), state);
  if (state.bridge.antigravity && agPeers.length) writeFileAtomic(path.join(tmp, 'rules', 'duet-bridge.md'), agRule(agPeers, state));
  for (const r of s.rules) {
    const raw = readIfExists(r.src);
    if (!raw?.trim()) continue;
    let body = stripMdBlock(raw).trim();
    if (Buffer.byteLength(body) > RULE_CAP) { log(`Antigravity rules: ${r.src} is over 24 KB; skipped`); continue; }
    writeFileAtomic(path.join(tmp, 'rules', r.name), `---\ntrigger: always_on\n---\n\n<!-- synced from ${r.src} by duet -->\n\n${body}\n`);
  }

  const copied = [];
  for (const sk of s.skills) {
    if (!fs.existsSync(sk.src)) { log(`Antigravity skills: skipped ${sk.name} (source gone)`); continue; }
    const dest = path.join(tmp, 'skills', sk.name);
    copyDir(sk.src, dest);
    if (sk.fromPrompt) {
      // A Codex prompt file becomes a one-file skill.
      fs.renameSync(dest, dest + '.prompt');
      ensureDir(dest);
      const body = fs.readFileSync(dest + '.prompt', 'utf8').replace(/\$ARGUMENTS|\$\d\b|\{\{args\}\}/g, 'what the user asked for');
      fs.rmSync(dest + '.prompt', { force: true });
      fs.writeFileSync(path.join(dest, 'SKILL.md'), body);
    }
    normalizeSkillFrontmatter(path.join(dest, 'SKILL.md'), sk.name);
    copied.push(sk.name);
  }

  fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  ensureDir(path.dirname(dir));
  replacePath(tmp, dir);
  state.agPluginWritten = true;
  const parts = [state.bridge.antigravity && 'bridge MCP server', Object.keys(s.servers).length && `${Object.keys(s.servers).length} synced MCP server(s)`, copied.length && `${copied.length} skill(s)`, s.rules.length && `${s.rules.length} rule file(s)`].filter(Boolean);
  log(`Antigravity: wrote plugin ${dir} (${parts.join(', ')})`);
}

// ---- Claude Code side ----------------------------------------------------------

export function bridgeClaudeDef() {
  const def = bridgeAntigravityDef();
  return { type: 'stdio', command: def.command, args: [...NODE_ARGS, CLI_PATH, 'mcp', '--as', 'claude'], env: def.env };
}

/**
 * Configure Claude Code according to the user's persisted runtime choice:
 * - `cage`: NEVER executes native `claude` or modifies ~/.claude.json. Reports or updates Cage host plugin only.
 * - `off`: NEVER executes native `claude` or Cage. Leaves old native entries untouched without launching `claude`.
 * - `native`: uses native `claude mcp add-json / remove` (never touches Cage).
 */
function renderClaude(state, log, { installPlugin = false } = {}) {
  const policy = resolveClaudePolicy(state);

  if (policy.effectiveRuntime === 'cage') {
    const profile = policy.cage?.profile || null;
    if (state.bridge.claude) {
      if (installPlugin) {
        installCagePlugin({ profile, log });
        state.claudeCode.cage.pluginInstalled = true;
      } else {
        const plug = inspectCagePlugin({ profile });
        log(`Claude Code (Cage): runtime is set to Cage (native host \`claude\` is not touched). Reverse host plugin: ${plug.installed && plug.valid ? `installed at ${plug.dir}` : 'not installed yet (run `node bin/duet.js cage-plugin preview` then `cage-plugin install --yes`)'}`);
      }
    } else if (state.claudeCode?.cage?.pluginInstalled) {
      removeCagePlugin({ profile, log });
      state.claudeCode.cage.pluginInstalled = false;
    }
    return;
  }

  if (policy.effectiveRuntime === 'off' || policy.effectiveRuntime !== 'native' || policy.ambiguous) {
    if (state.claudeCode?.cage?.pluginInstalled) {
      removeCagePlugin({ profile: policy.cage?.profile || null, log });
      state.claudeCode.cage.pluginInstalled = false;
    }
    // Never launch native `claude` when runtime is off or unconfirmed.
    return;
  }

  // Confirmed native runtime: never touches Cage.
  const bin = claudeBin(state);
  if (state.bridge.claude) {
    if (!bin || !fs.existsSync(bin)) {
      throw new Error(`Claude Code (the claude command) was not found${process.env.DUET_CLAUDE_BIN ? ` at ${bin}` : ''}. Install it first, switch to Cage (\`--claude-runtime cage\`), or leave Claude out (\`--agents codex,antigravity\`).`);
    }
    spawnCmdSync(bin, ['mcp', 'remove', '-s', 'user', 'duet'], { encoding: 'utf8', timeout: 60000 }); // replace an older entry
    const r = spawnCmdSync(bin, ['mcp', 'add-json', '-s', 'user', 'duet', JSON.stringify(bridgeClaudeDef())], { encoding: 'utf8', timeout: 60000 });
    if (r.status !== 0) throw new Error(`claude mcp add-json failed: ${(r.stderr || r.stdout || r.error?.message || '').trim().slice(0, 300)}`);
    state.claudeMcpAdded = true;
    log('Claude Code: duet MCP server added (user scope, in ~/.claude.json; your CLAUDE.md is not touched)');
  } else if (state.claudeMcpAdded) {
    if (bin && fs.existsSync(bin)) spawnCmdSync(bin, ['mcp', 'remove', '-s', 'user', 'duet'], { encoding: 'utf8', timeout: 60000 });
    state.claudeMcpAdded = false;
    log('Claude Code: duet MCP server removed');
  }
}

// ---- public -------------------------------------------------------------------

export function render(state, log = console.log, opts = {}) {
  renderCodex(state, log);
  renderAntigravity(state, log);
  renderClaude(state, log, opts);
  saveState(state);
}

/**
 * The agents found on this machine, for a first install without --agents.
 * Respects any already-chosen Claude runtime; on a fresh machine with both native
 * Claude and Cage (or Cage-only without opt-in), does not guess a Claude runtime.
 */
export function detectAgents(state = loadState()) {
  const found = [];
  const bin = codexBin();
  if (bin.includes(path.sep) ? fs.existsSync(bin) : which(bin)) found.push('codex');
  if (agyInstalled() || (!IS_WIN && fs.existsSync('/Applications/Antigravity.app')) || fs.existsSync(paths.agDaemonDir) || (IS_WIN && fs.existsSync(paths.agConfigDir))) found.push('antigravity');

  const policy = resolveClaudePolicy(state);
  if (policy.corrupt || policy.ambiguous || policy.effectiveRuntime === 'off') return found;
  if (policy.effectiveRuntime === 'cage') {
    if (cageExists()) found.push('claude');
    return found;
  }
  if (policy.effectiveRuntime === 'native') {
    if (nativeClaudeExists()) found.push('claude');
    return found;
  }
  // Unconfigured machine: detection alone never enables Claude Code.
  return found;
}

/**
 * Set duet up for `agents` (any two or all three). Without a list: keep what is set up
 * already, or, the first time, use the agents found on this machine.
 */
export function install({
  agents = null,
  claudeRuntime = undefined,
  cageAccount = undefined,
  cageProfile = undefined,
  allowAntigravityClaude = undefined,
  installCagePluginFlag = false,
  force = false,
} = {}, log = console.log) {
  const state = loadState();
  if (state._corrupt && !force) {
    throw new Error(`${state._corrupt}\nFix or back up ${paths.stateFile} before installing, or pass --force.`);
  }

  // Apply explicit Claude runtime flags before evaluating agents.
  if (claudeRuntime !== undefined || cageAccount !== undefined || cageProfile !== undefined || allowAntigravityClaude !== undefined) {
    if (claudeRuntime === 'off' && agents?.includes('claude')) {
      throw new Error('Conflict: cannot enable `claude` in `--agents` while setting `--claude-runtime off`. Omit `claude` from `--agents` or choose `--claude-runtime native|cage`.');
    }
    updateClaudeRuntime(state, {
      runtime: claudeRuntime,
      cageAccount,
      cageProfile,
      allowAntigravityClaude,
      force,
    });
  }

  const current = AGENTS.filter((a) => state.bridge[a]);
  let want = agents || (current.length ? current : detectAgents(state));
  if (claudeRuntime === 'off') want = want.filter((a) => a !== 'claude');
  if ((claudeRuntime === 'cage' || claudeRuntime === 'native') && !agents && !want.includes('claude')) {
    want = [...want, 'claude'];
  }

  const unknown = want.filter((a) => !AGENTS.includes(a));
  if (unknown.length) throw new Error(`Unknown agent(s): ${unknown.join(', ')}. Choose from: ${AGENTS.join(', ')}.`);
  if (want.length < 1) throw new Error('Choose at least one agent.');

  const policy = resolveClaudePolicy(state);
  if (want.includes('claude')) {
    if (policy.effectiveRuntime === 'off') {
      throw new Error('Claude is disabled (claudeCode.runtime = off). Pass `--claude-runtime native` or `--claude-runtime cage` to enable it.');
    }
    if (!policy.configuredRuntime && !policy.explicit) {
      const hasNative = nativeClaudeExists();
      const hasCage = cageExists();
      if (!hasNative && !hasCage) {
        throw new Error(`Neither native Claude Code nor Claude Cage was found on this machine. Install native Claude Code or Claude Cage first, or omit \`claude\` (e.g. \`--agents codex,antigravity --claude-runtime off\`).\n\n${formatRuntimeChoicePrompt({ hasNative, hasCage })}`);
      }
      const detected = hasNative && hasCage
        ? 'Both native Claude Code and Claude Cage are detected'
        : hasCage
          ? 'Claude Cage is detected (native Claude Code is not)'
          : 'Native Claude Code is detected on disk (detection does not count as an explicit choice)';
      throw new Error(`${detected}; duet requires an explicit Claude runtime selection before enabling Claude.\n\n${formatRuntimeChoicePrompt({ hasNative, hasCage })}`);
    }
  } else if (!agents && !current.length && !policy.configuredRuntime) {
    // Fresh auto-install skipped Claude because no runtime was explicitly chosen yet: remind user clearly.
    const hasNative = nativeClaudeExists();
    const hasCage = cageExists();
    if (hasNative || hasCage) {
      const what = hasNative && hasCage ? 'both native Claude Code and Claude Cage were detected' : hasCage ? 'Claude Cage was detected' : 'native Claude Code was detected';
      log(`Note: ${what}, so duet did not guess a Claude runtime. Choose explicitly with \`node bin/duet.js claude-runtime native|cage|off\` when ready.`);
    }
  }

  for (const a of AGENTS) state.bridge[a] = want.includes(a);
  log(`Setting duet up for: ${want.map((a) => PRETTY[a]).join(', ')}${want.length === 1 ? ' (with one agent it can only reach Claude inside Antigravity if enabled, or nothing; add another with --agents)' : ''}`);
  render(state, log, { installPlugin: installCagePluginFlag });
  return state;
}

export function uninstall({ purge = false } = {}, log = console.log) {
  const state = loadState();
  const prevPolicy = resolveClaudePolicy(state);
  state.bridge = { codex: false, antigravity: false, claude: false };
  state.sync.toAntigravity = { servers: {}, skills: [], rules: [] };
  state.sync.toCodex = { servers: {}, skills: [], rules: [] };
  // Preserve runtime isolation during uninstall: never run native `claude` unless confirmed native.
  if (prevPolicy.effectiveRuntime !== 'native') {
    state.claudeMcpAdded = false;
  }
  render(state, log);
  if (purge) {
    fs.rmSync(paths.duetHome, { recursive: true, force: true });
    log(`Removed ${paths.duetHome} (tasks, messages, backups).`);
  }
}

export const _markers = { PLUGIN_MARKER, SKILL_MARKER, MD_BEGIN, MD_END };
