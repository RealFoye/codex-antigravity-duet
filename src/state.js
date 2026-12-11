// What duet has installed or synced, so every write can be regenerated and undone.
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir } from './paths.js';

const EMPTY = {
  bridge: { codex: false, antigravity: false, claude: false },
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

export function loadState() {
  try {
    const s = JSON.parse(fs.readFileSync(paths.stateFile, 'utf8'));
    // State files from 0.1 have no ownership flags; infer them from what was installed.
    const anySync = (d) => d && (Object.keys(d.servers || {}).length || d.skills?.length || d.rules?.length);
    s.agPluginWritten ??= Boolean(s.bridge?.antigravity || anySync(s.sync?.toAntigravity));
    s.codexAgentsMdManaged ??= Boolean(s.bridge?.codex || s.sync?.toCodex?.rules?.length);
    return {
      ...structuredClone(EMPTY),
      ...s,
      bridge: { ...EMPTY.bridge, ...s.bridge },
      sync: {
        ...structuredClone(EMPTY.sync),
        ...s.sync,
        toAntigravity: { ...EMPTY.sync.toAntigravity, ...s.sync?.toAntigravity },
        toCodex: { ...EMPTY.sync.toCodex, ...s.sync?.toCodex },
      },
    };
  } catch { return structuredClone(EMPTY); }
}

export function saveState(s) {
  ensureDir(path.dirname(paths.stateFile));
  fs.writeFileSync(paths.stateFile + '.tmp', JSON.stringify(s, null, 2));
  fs.renameSync(paths.stateFile + '.tmp', paths.stateFile);
}
