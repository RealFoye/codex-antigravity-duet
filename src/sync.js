// Config sync: work out what to share between Codex and Antigravity, show it,
// and (with --apply) store the selection in state.json and render it.
//   Codex → Antigravity: [mcp_servers] in config.toml, ~/.codex/skills, ~/.codex/prompts, ~/.codex/AGENTS.md
//                        → the duet plugin in ~/.gemini/config/plugins/duet
//   Antigravity → Codex: ~/.gemini/config/mcp_config.json, ~/.gemini/config/skills, GEMINI.md/AGENTS.md
//                        → duet's block in config.toml, ~/.codex/skills, duet's block in ~/.codex/AGENTS.md
import fs from 'node:fs';
import path from 'node:path';
import { paths, home } from './paths.js';
import { readCodexConfig } from './codex-config.js';
import { loadState } from './state.js';
import { render, stripMdBlock, _markers } from './setup.js';

// Servers the Codex desktop app wires up for itself; they only work inside Codex.
const CODEX_INTERNAL = new Set(['computer-use', 'node_repl', 'cua_repl', 'codex_app', 'duet', 'cxag']); // cxag: this project's old name
const APP_PATHS = ['/Applications/ChatGPT.app', '/Applications/Codex.app', '/.codex/plugins/', '/.codex/computer-use', '/.cache/codex-runtimes/',
  '/AppData/Local/Programs/Codex/', '/WindowsApps/OpenAI.'].map((p) => p.toLowerCase());

const VAR_RE = /^\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?$/;

function readJson(file) {
  try {
    const t = fs.readFileSync(file, 'utf8');
    return t.trim() ? JSON.parse(t) : {};
  } catch (e) { return e.code === 'ENOENT' ? {} : { __error: e.message }; }
}

function listSkillDirs(root) {
  let names = [];
  try { names = fs.readdirSync(root, { withFileTypes: true }); } catch { return []; }
  return names
    .filter((d) => (d.isDirectory() || d.isSymbolicLink()) && !d.name.startsWith('.'))
    .map((d) => ({ name: d.name, src: path.join(root, d.name) }))
    .filter((d) => fs.existsSync(path.join(d.src, 'SKILL.md')));
}

const expandHome = (p) => (p && p.startsWith('~') ? path.join(home(), p.slice(1)) : p);

// ---- MCP server conversion ---------------------------------------------------

/** Codex [mcp_servers.<name>] → Antigravity mcp_config entry. Returns {def} or {skip}. */
export function codexToAntigravity(name, c) {
  if (CODEX_INTERNAL.has(name)) return { skip: 'used internally by the Codex app' };
  const where = [c.command, c.cwd, ...(c.args || [])].filter(Boolean).join(' ').replace(/\\/g, '/').toLowerCase();
  if (APP_PATHS.some((p) => where.includes(p)) || /^\.\.?[\\/]/.test(c.command || '')) return { skip: 'points inside the Codex app' };
  const def = {};
  const variables = [];
  const needVar = (v, title) => { if (!variables.some((x) => x.name === v)) variables.push({ name: v, title: title || v, description: `Value of $${v} (was read from the environment by Codex).` }); };
  if (c.command) {
    def.command = expandHome(c.command);
    if (c.args?.length) def.args = c.args;
    if (c.env && Object.keys(c.env).length) {
      const env = {};
      for (const [k, v] of Object.entries(c.env)) {
        const m = String(v).match(VAR_RE);
        if (m && m[1] === k) continue; // pass-through; the process inherits it anyway
        env[k] = String(v);
      }
      if (Object.keys(env).length) def.env = env;
    }
    if (c.cwd) {
      const cwd = expandHome(c.cwd);
      if (!path.isAbsolute(cwd)) return { skip: `relative cwd "${c.cwd}"` };
      def.cwd = cwd;
    }
  } else if (c.url) {
    def.url = c.url;
    const headers = { ...(c.http_headers || {}) };
    for (const [h, v] of Object.entries(c.env_http_headers || {})) { headers[h] = `\${${v}}`; needVar(v); }
    if (c.bearer_token_env_var) { headers.Authorization = `Bearer \${${c.bearer_token_env_var}}`; needVar(c.bearer_token_env_var, 'Bearer token'); }
    if (Object.keys(headers).length) def.headers = headers;
  } else {
    return { skip: 'no command or url' };
  }
  if (c.enabled === false) def.disabled = true;
  if (variables.length) def.variables = variables;
  return { def, variables: variables.map((v) => v.name) };
}

/** Antigravity mcp_config entry → Codex [mcp_servers.<name>]. Returns {def} or {skip}. */
export function antigravityToCodex(name, a) {
  const def = {};
  const notes = [];
  if (a.command) {
    def.command = a.command;
    if (a.args?.length) def.args = a.args;
    if (a.env && Object.keys(a.env).length) def.env = Object.fromEntries(Object.entries(a.env).map(([k, v]) => [k, String(v)]));
    if (a.cwd) def.cwd = a.cwd;
    if (/\$\{PLUGIN_(ROOT|DATA)\}/.test(JSON.stringify(a))) return { skip: 'uses ${PLUGIN_ROOT}/${PLUGIN_DATA}, which only Antigravity expands' };
  } else if (a.url || a.serverUrl) {
    def.url = a.url || a.serverUrl;
    const literal = {};
    for (const [h, v] of Object.entries(a.headers || {})) {
      const bearer = String(v).match(/^Bearer\s+\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
      const whole = String(v).match(/^\$\{([A-Za-z_][A-Za-z0-9_]*)\}$/);
      if (h.toLowerCase() === 'authorization' && bearer) def.bearer_token_env_var = bearer[1];
      else if (whole) (def.env_http_headers ||= {})[h] = whole[1];
      else literal[h] = String(v);
    }
    if (Object.keys(literal).length) def.http_headers = literal;
    if (def.bearer_token_env_var || def.env_http_headers) notes.push('reads secrets from environment variables; set them where Codex runs');
  } else {
    return { skip: 'no command or url' };
  }
  if (a.disabled) def.enabled = false;
  return { def, notes };
}

// ---- plan --------------------------------------------------------------------

export function plan({ from = 'both', include = ['mcp', 'skills', 'rules'], exclude = [] } = {}) {
  const state = loadState();
  const ex = new Set(exclude);
  const toAg = { servers: [], skills: [], rules: [], warnings: [] };
  const toCx = { servers: [], skills: [], rules: [], warnings: [] };

  const codexCfg = readCodexConfig();
  const agMcp = readJson(paths.agMcpConfig);
  const agServerNames = new Set(Object.keys(agMcp.mcpServers || {}));
  const ownCodexNames = new Set(state.codexManagedNames);
  const codexUserServers = Object.fromEntries(Object.entries(codexCfg.data.mcp_servers || {}).filter(([n]) => !ownCodexNames.has(n)));

  if (from === 'both' || from === 'codex') {
    if (!codexCfg.ok) toAg.warnings.push(`Codex config: ${codexCfg.error}`);
    if (include.includes('mcp')) {
      for (const [name, c] of Object.entries(codexUserServers)) {
        if (ex.has(name)) { toAg.servers.push({ name, skip: 'excluded' }); continue; }
        const r = codexToAntigravity(name, c);
        const target = agServerNames.has(name) || name === 'bridge' ? `codex-${name}` : name;
        toAg.servers.push({ name, target, ...r });
      }
    }
    if (include.includes('skills')) {
      const agHas = new Set(listSkillDirs(paths.agSkills).map((s) => s.name));
      for (const s of listSkillDirs(paths.codexSkills)) {
        if (fs.existsSync(path.join(s.src, _markers.SKILL_MARKER))) continue; // came from Antigravity
        if (ex.has(s.name)) toAg.skills.push({ ...s, skip: 'excluded' });
        else if (agHas.has(s.name)) toAg.skills.push({ ...s, skip: 'Antigravity already has a skill with this name' });
        else toAg.skills.push(s);
      }
      let prompts = [];
      try { prompts = fs.readdirSync(paths.codexPrompts).filter((f) => f.endsWith('.md')); } catch { /* none */ }
      for (const f of prompts) {
        const name = f.replace(/\.md$/, '').toLowerCase().replace(/[^a-z0-9-]+/g, '-');
        if (ex.has(name)) continue;
        toAg.skills.push({ name, src: path.join(paths.codexPrompts, f), fromPrompt: true });
      }
    }
    if (include.includes('rules')) {
      const t = fs.existsSync(paths.codexAgentsMd) ? stripMdBlock(fs.readFileSync(paths.codexAgentsMd, 'utf8')).trim() : '';
      if (t && !ex.has('AGENTS.md')) toAg.rules.push({ name: 'codex-AGENTS.md', src: paths.codexAgentsMd, bytes: Buffer.byteLength(t) });
    }
  }

  if (from === 'both' || from === 'antigravity') {
    if (agMcp.__error) toCx.warnings.push(`Antigravity mcp_config.json: ${agMcp.__error}`);
    if (include.includes('mcp')) {
      for (const [name, a] of Object.entries(agMcp.mcpServers || {})) {
        if (ex.has(name)) { toCx.servers.push({ name, skip: 'excluded' }); continue; }
        const r = antigravityToCodex(name, a);
        const target = codexUserServers[name] || name === 'duet' ? `ag-${name}` : name;
        toCx.servers.push({ name, target, ...r });
      }
    }
    if (include.includes('skills')) {
      for (const s of listSkillDirs(paths.agSkills)) {
        const dest = path.join(paths.codexSkills, s.name);
        if (ex.has(s.name)) toCx.skills.push({ ...s, skip: 'excluded' });
        else if (fs.existsSync(dest) && !fs.existsSync(path.join(dest, _markers.SKILL_MARKER))) toCx.skills.push({ ...s, skip: 'Codex already has a skill with this name' });
        else toCx.skills.push(s);
      }
    }
    if (include.includes('rules')) {
      for (const f of paths.agRuleFiles) {
        const t = fs.existsSync(f) ? fs.readFileSync(f, 'utf8').trim() : '';
        if (t) toCx.rules.push({ src: f, bytes: Buffer.byteLength(t) });
      }
    }
  }
  return { from, include, toAntigravity: toAg, toCodex: toCx };
}

export function describePlan(p) {
  const out = [];
  const section = (title, part, dest) => {
    out.push(`${title}  →  ${dest}`);
    const take = (xs) => xs.filter((x) => !x.skip);
    const skipped = [...part.servers, ...part.skills].filter((x) => x.skip);
    const servers = take(part.servers);
    const skills = take(part.skills);
    out.push(`  MCP servers (${servers.length}): ${servers.map((s) => (s.target !== s.name ? `${s.name} as ${s.target}` : s.name) + (s.variables?.length ? ` [needs ${s.variables.join(', ')}]` : '') + (s.notes?.length ? ` [${s.notes.join('; ')}]` : '')).join(', ') || '—'}`);
    out.push(`  Skills (${skills.length}): ${skills.map((s) => s.name).join(', ') || '—'}`);
    out.push(`  Rules (${part.rules.length}): ${part.rules.map((r) => `${r.src} (${r.bytes} bytes)`).join(', ') || '—'}`);
    if (skipped.length) out.push(`  Skipped: ${skipped.map((s) => `${s.name} (${s.skip})`).join('; ')}`);
    for (const w of part.warnings) out.push(`  Warning: ${w}`);
  };
  if (p.from !== 'antigravity') section('Codex → Antigravity', p.toAntigravity, paths.agPluginDir);
  if (p.from !== 'codex') section('Antigravity → Codex', p.toCodex, `${paths.codexConfig}, ${paths.codexSkills}, ${paths.codexAgentsMd}`);
  return out.join('\n');
}

/** Store the plan's selection and write it out. Directions not in the plan keep their earlier selection. */
export function applyPlan(p, log = console.log) {
  const state = loadState();
  const take = (xs) => xs.filter((x) => !x.skip);
  if (p.from !== 'antigravity') {
    state.sync.toAntigravity = {
      servers: p.include.includes('mcp') ? Object.fromEntries(take(p.toAntigravity.servers).map((s) => [s.target, s.def])) : state.sync.toAntigravity.servers,
      skills: p.include.includes('skills') ? take(p.toAntigravity.skills).map(({ name, src, fromPrompt }) => ({ name, src, ...(fromPrompt ? { fromPrompt } : {}) })) : state.sync.toAntigravity.skills,
      rules: p.include.includes('rules') ? p.toAntigravity.rules.map(({ name, src }) => ({ name, src })) : state.sync.toAntigravity.rules,
    };
  }
  if (p.from !== 'codex') {
    state.sync.toCodex = {
      servers: p.include.includes('mcp') ? Object.fromEntries(take(p.toCodex.servers).map((s) => [s.target, s.def])) : state.sync.toCodex.servers,
      skills: p.include.includes('skills') ? take(p.toCodex.skills).map(({ name, src }) => ({ name, src })) : state.sync.toCodex.skills,
      rules: p.include.includes('rules') ? p.toCodex.rules.map(({ src }) => ({ src })) : state.sync.toCodex.rules,
    };
  }
  state.sync.lastRun = new Date().toISOString();
  render(state, log);
  return state;
}
