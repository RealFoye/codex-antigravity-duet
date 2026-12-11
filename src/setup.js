// Install / uninstall the bridge, and write synced config to disk.
// Everything here is regenerated from state.json, so re-running is always safe.
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, nodeBin, CLI_PATH } from './paths.js';
import { loadState, saveState } from './state.js';
import { writeManagedServers } from './codex-config.js';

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
      ...(process.env.DUET_CODEX_MODEL ? { DUET_CODEX_MODEL: process.env.DUET_CODEX_MODEL } : {}),
      ...(process.env.DUET_AG_BACKEND ? { DUET_AG_BACKEND: process.env.DUET_AG_BACKEND } : {}),
      ...(process.env.DUET_CODEX_BACKEND ? { DUET_CODEX_BACKEND: process.env.DUET_CODEX_BACKEND } : {}),
    },
  };
}

const BRIDGE_RULE = `---
trigger: always_on
---

# duet: Codex bridge

You are connected to OpenAI Codex, another coding agent on this machine, through the duet MCP tools
(server \`duet_bridge\`). The user does not need to say "duet".

- Whenever the user mentions Codex in any way ("让 Codex…", "问问 Codex", "交给 Codex", "用 Codex 审查/写/查…",
  "let Codex…"), use the \`ask_codex\` tool with the project folder as \`cwd\`, then \`task_wait\` for the result.
  Do not run the \`codex\` command-line tool yourself: it may be an outdated version, and its result is not tracked.
- Codex works read-only by default. Pass \`allow_edits: true\` only when the user asked for changes.
- Write the prompt as a brief, since Codex cannot see your conversation: the user's request in their own words,
  the goal, what not to touch, the acceptance criteria, and facts you have confirmed (no guesses).
- When a command shows whether the work is right (\`npm test\`, \`pytest\`, \`cargo test\` …), pass it as \`check\`:
  duet runs it after Codex finishes and adds PASSED/FAILED with the output, so you review with evidence.
- Results show the tokens each task used and how much of Codex's usage limits is used. Near a limit duet stops
  handing work to Codex: tell the user, and go on only with their words as \`user_approval\`.
- The task appears as its own thread in the Codex app, in the project of \`cwd\` (created if missing), so the user
  can open it there, watch it and continue it. Tell the user so when you hand something over.
- Models: the first \`ask_codex\` lists Codex's models and thinking levels instead of starting. Show them to the
  user, let the user choose, save it with \`set_codex_model\`, then ask again. When the user wants another model or
  thinking level later ("换成 gpt-6.2-sol", "思考等级调高"), call \`set_codex_model\`; \`codex_models\` lists them.
- To discuss or challenge Codex's answer, use \`task_followup\` on the finished task: it continues the same
  Codex session, so Codex keeps its context. Report the outcome of the discussion to the user.
- "Codex writes, you review" (让 Codex 写/改，你来审查): call \`ask_codex\` with \`isolate: true\`. Codex works in a
  separate git worktree and the result includes the diff. Review it yourself; if it is not good, send concrete
  changes with \`task_followup\` (same worktree, Codex redoes it); repeat until it is good, then \`task_apply\`
  brings it into the project (or \`task_discard\` drops it). Tell the user what you accepted and why.
- When duet stops for a usage limit, tell the user and ask: wait and continue by itself after the reset
  (\`resume_after_reset: true\` with their words as \`user_approval\`), another model, or do it yourself.
- Round limit: one conversation with Codex (a task and its follow-ups) may have a few rounds (5 by default).
  Then duet refuses more \`task_followup\`: stop, tell the user where things stand and why it has not converged,
  and ask whether to keep going.
  Only if the user says so, call \`task_followup\` with \`user_approval\` set to the user's words. Never start a
  new task to get around the limit.
- If a prompt starts with \`[duet task <id>]\`, Codex handed that task to you: do it; your final answer is
  returned to Codex automatically. Never hand such a task back to Codex.
- \`read_inbox\` shows notes Codex left for you; \`send_message\` leaves one for Codex.
`;

const CODEX_RULE = `## duet: Antigravity bridge

You are connected to Google Antigravity, another coding agent on this machine, through the duet MCP tools.
The user does not need to say "duet".

- Whenever the user mentions Antigravity in any way ("让 Antigravity…", "问问 Antigravity", "交给 Antigravity",
  "let Antigravity…"), use the \`ask_antigravity\` tool with the project folder as \`cwd\`, then \`task_wait\` for
  the result. Do not run the \`agy\` CLI or drive the Antigravity app yourself.
- Antigravity works read-only by default. Pass \`allow_edits: true\` only when the user asked for changes.
- Write the prompt as a brief, since Antigravity cannot see your conversation: the user's request in their own
  words, the goal, what not to touch, the acceptance criteria, and facts you have confirmed (no guesses).
- When a command shows whether the work is right (\`npm test\`, \`pytest\`, \`cargo test\` …), pass it as \`check\`:
  duet runs it after Antigravity finishes and adds PASSED/FAILED with the output, so you review with evidence.
- When the Antigravity app is running, the task appears as its own conversation in the app, in the project of
  \`cwd\` (created if missing), so the user can open it there, watch it and continue it. Tell the user so when you
  hand something over. (If the app is closed, it runs with the agy CLI instead and is not shown in the app.)
- Models: the first \`ask_antigravity\` lists Antigravity's models and thinking levels instead of starting. Show them
  to the user, let the user choose, save it with \`set_antigravity_model\`, then ask again. When the user wants another
  model or thinking level later, call \`set_antigravity_model\`; \`antigravity_models\` lists them.
- To discuss or challenge Antigravity's answer, use \`task_followup\` on the finished task: it continues the same
  Antigravity conversation. Report the outcome of the discussion to the user.
- "Antigravity writes, you review" (让 Antigravity 写/改，你来审查): call \`ask_antigravity\` with \`isolate: true\`.
  Antigravity works in a separate git worktree and the result includes the diff. Review it yourself; if it is not
  good, send concrete changes with \`task_followup\` (same worktree, Antigravity redoes it); repeat until it is good,
  then \`task_apply\` brings it into the project (or \`task_discard\` drops it). Tell the user what you accepted.
- Antigravity's quota is per model. When the chosen model has none left, duet uses the user's fallback model
  (\`set_antigravity_model\` with \`fallback\`, e.g. a Claude model when Gemini runs out) or stops and lists the
  models that still have quota: tell the user and ask (another model, a fallback, or \`resume_after_reset\`).
- Round limit: one conversation with Antigravity (a task and its follow-ups) may have a few rounds (5 by
  default). Then duet refuses more \`task_followup\`: stop, tell the user where things stand and why it has not
  converged, and ask whether to keep going. Only if the user says so, call \`task_followup\` with \`user_approval\` set to the user's words.
  Never start a new task to get around the limit.
- If a prompt starts with \`[duet task <id>]\`, Antigravity handed that task to you; your final message is
  returned to it automatically, so make it a complete report.
- \`read_inbox\` shows notes Antigravity left for you; \`send_message\` leaves one for Antigravity.`;

// ---- small fs helpers ------------------------------------------------------

function writeFileAtomic(file, content) {
  ensureDir(path.dirname(file));
  fs.writeFileSync(file + '.duet-tmp', content);
  fs.renameSync(file + '.duet-tmp', file);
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
  const parts = [
    ...(state.bridge.codex ? [CODEX_RULE] : []),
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
    version: '0.6.0',
    description: 'Delegate tasks to and from OpenAI Codex, share a mailbox, and use MCP servers, skills and rules synced from Codex.',
  }, null, 2) + '\n');

  const mcpServers = {};
  if (state.bridge.antigravity) mcpServers.bridge = bridgeAntigravityDef();
  Object.assign(mcpServers, s.servers);
  if (Object.keys(mcpServers).length) fs.writeFileSync(path.join(tmp, 'mcp_config.json'), JSON.stringify({ mcpServers }, null, 2) + '\n');

  if (state.bridge.antigravity) writeFileAtomic(path.join(tmp, 'rules', 'duet-bridge.md'), BRIDGE_RULE);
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

  fs.rmSync(dir, { recursive: true, force: true });
  ensureDir(path.dirname(dir));
  fs.renameSync(tmp, dir);
  state.agPluginWritten = true;
  const parts = [state.bridge.antigravity && 'bridge MCP server', Object.keys(s.servers).length && `${Object.keys(s.servers).length} synced MCP server(s)`, copied.length && `${copied.length} skill(s)`, s.rules.length && `${s.rules.length} rule file(s)`].filter(Boolean);
  log(`Antigravity: wrote plugin ${dir} (${parts.join(', ')})`);
}

// ---- public -------------------------------------------------------------------

export function render(state, log = console.log) {
  renderCodex(state, log);
  renderAntigravity(state, log);
  saveState(state);
}

export function install({ codex = true, antigravity = true } = {}, log = console.log) {
  const state = loadState();
  if (codex) state.bridge.codex = true;
  if (antigravity) state.bridge.antigravity = true;
  render(state, log);
  return state;
}

export function uninstall({ purge = false } = {}, log = console.log) {
  const state = loadState();
  state.bridge = { codex: false, antigravity: false };
  state.sync.toAntigravity = { servers: {}, skills: [], rules: [] };
  state.sync.toCodex = { servers: {}, skills: [], rules: [] };
  render(state, log);
  if (purge) {
    fs.rmSync(paths.duetHome, { recursive: true, force: true });
    log(`Removed ${paths.duetHome} (tasks, messages, backups).`);
  }
}

export const _markers = { PLUGIN_MARKER, SKILL_MARKER, MD_BEGIN, MD_END };
