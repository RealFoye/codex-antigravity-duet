// What duet has installed or synced, so every write can be regenerated and undone.
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, replacePath } from './paths.js';

export const CLAUDE_RUNTIMES = ['native', 'cage', 'off'];

const EMPTY_CLAUDE_CODE = {
  runtime: null,                // null | 'native' | 'cage' | 'off'
  allowAntigravityClaude: null, // null | true | false (orthogonal provider setting)
  cage: {
    account: null,              // non-sensitive account selector (id / name / number)
    profile: null,              // optional CLAUDE_CAGE_CONFIG path
    pluginInstalled: false,
    verifiedAt: null,
  },
  chosenAt: null,
  source: null,                 // 'explicit' | 'migrated-explicit' | 'auto-detected' | 'legacy-auto' | null
};

const EMPTY = {
  bridge: { codex: false, antigravity: false, claude: false },
  claudeCode: EMPTY_CLAUDE_CODE,
  codexManagedNames: [],          // [mcp_servers.*] names currently in our config.toml block
  codexSyncedSkills: [],          // folders we created under ~/.codex/skills
  codexAgentsMdCreated: false,    // ~/.codex/AGENTS.md did not exist before duet wrote its block
  codexAgentsMdManaged: false,    // duet's block is currently in ~/.codex/AGENTS.md
  agPluginWritten: false,         // duet's Antigravity plugin folder is currently on disk
  sync: {
    toAntigravity: { servers: {}, skills: [], rules: [] }, // into the duet plugin
    toCodex: { servers: {}, skills: [], rules: [] },       // into config.toml / skills / AGENTS.md
    lastRun: null,
  },
};

function validateClaudeCode(cc) {
  if (cc === undefined || cc === null) return null;
  if (typeof cc !== 'object' || Array.isArray(cc)) return 'claudeCode must be an object';
  if (cc.runtime !== undefined && cc.runtime !== null && !CLAUDE_RUNTIMES.includes(cc.runtime)) {
    return `claudeCode.runtime "${cc.runtime}" is invalid (expected native, cage, off, or null)`;
  }
  if (cc.allowAntigravityClaude !== undefined && cc.allowAntigravityClaude !== null && typeof cc.allowAntigravityClaude !== 'boolean') {
    return 'claudeCode.allowAntigravityClaude must be a boolean or null';
  }
  if (cc.cage !== undefined && cc.cage !== null && (typeof cc.cage !== 'object' || Array.isArray(cc.cage))) {
    return 'claudeCode.cage must be an object';
  }
  return null;
}

export function loadState() {
  const file = paths.stateFile;
  if (!fs.existsSync(file)) return structuredClone(EMPTY);
  let s;
  try {
    s = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (!s || typeof s !== 'object' || Array.isArray(s)) throw new Error('state file must be a JSON object');
  } catch (e) {
    const fallback = structuredClone(EMPTY);
    fallback._corrupt = `Could not read ${file}: ${e.message}`;
    return fallback;
  }
  const ccErr = validateClaudeCode(s.claudeCode);
  // State files from 0.1 have no ownership flags; infer them from what was installed.
  const anySync = (d) => d && (Object.keys(d.servers || {}).length || d.skills?.length || d.rules?.length);
  s.agPluginWritten ??= Boolean(s.bridge?.antigravity || anySync(s.sync?.toAntigravity));
  s.codexAgentsMdManaged ??= Boolean(s.bridge?.codex || s.sync?.toCodex?.rules?.length);
  const cc = (!ccErr && s.claudeCode) ? s.claudeCode : {};
  const merged = {
    ...structuredClone(EMPTY),
    ...s,
    bridge: { ...EMPTY.bridge, ...(s.bridge && typeof s.bridge === 'object' ? s.bridge : {}) },
    claudeCode: {
      ...structuredClone(EMPTY_CLAUDE_CODE),
      ...cc,
      cage: { ...EMPTY_CLAUDE_CODE.cage, ...(cc.cage && typeof cc.cage === 'object' ? cc.cage : {}) },
    },
    sync: {
      ...structuredClone(EMPTY.sync),
      ...(s.sync && typeof s.sync === 'object' ? s.sync : {}),
      toAntigravity: { ...EMPTY.sync.toAntigravity, ...s.sync?.toAntigravity },
      toCodex: { ...EMPTY.sync.toCodex, ...s.sync?.toCodex },
    },
  };
  if (ccErr) merged._corrupt = `Invalid duet configuration in ${file}: ${ccErr}`;
  return merged;
}

export function saveState(s) {
  const copy = { ...s };
  delete copy._corrupt;
  ensureDir(path.dirname(paths.stateFile));
  fs.writeFileSync(paths.stateFile + '.tmp', JSON.stringify(copy, null, 2) + '\n');
  replacePath(paths.stateFile + '.tmp', paths.stateFile);
}
