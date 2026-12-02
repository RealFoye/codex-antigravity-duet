// duet was called cxag before 0.4. `duet install` moves an old cxag setup over once:
// it carries over the tasks, the user's choices (models, round limit) and what was synced,
// and takes out what cxag wrote into Codex and Antigravity, so the two never run side by
// side. cxag's task folders stay in ~/.cxag: isolated tasks' git worktrees live there, and
// git knows them by that path.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { paths, ensureDir } from './paths.js';
import { removeMarkedBlock } from './codex-config.js';
import { stripMdBlock } from './setup.js';

const OLD = {
  home: () => path.join(process.env.HOME || os.homedir(), '.cxag'),
  tomlBegin: '# >>> cxag managed block',
  tomlEnd: '# <<< cxag managed block <<<',
  mdBegin: /<!-- >>> cxag[^\n]*-->/,
  mdEnd: '<!-- <<< cxag <<< -->',
  plugin: () => path.join(paths.agPluginsDir, 'cxag'),
  pluginMarker: '.cxag-managed',
  skillMarker: '.cxag-synced',
};
const NEW_SKILL_MARKER = '.duet-synced';

const sqlString = (s) => `'${s.replace(/'/g, "''")}'`;

/** Move an old cxag setup over to duet, once. Returns true if there was one. */
export function migrateFromCxag(log = console.log) {
  const oldHome = OLD.home();
  const oldStateFile = path.join(oldHome, 'state.json');
  if (!fs.existsSync(oldStateFile) || path.resolve(oldHome) === path.resolve(paths.duetHome)) return false;
  log(`Found cxag (duet's old name) in ${oldHome}; moving it over to duet.`);
  ensureDir(paths.duetHome);
  const oldState = JSON.parse(fs.readFileSync(oldStateFile, 'utf8'));

  // Tasks, messages and the user's choices.
  const oldDb = path.join(oldHome, 'hub.db');
  if (fs.existsSync(oldDb) && !fs.existsSync(paths.hubDb)) {
    const db = new DatabaseSync(oldDb);
    try { db.exec(`VACUUM INTO ${sqlString(paths.hubDb)}`); } finally { db.close(); }
    log(`  Tasks, messages and your choices: copied to ${paths.hubDb}`);
  }
  // What was installed and synced, so this install re-creates it under the new name.
  if (!fs.existsSync(paths.stateFile)) {
    const s = { ...oldState, codexManagedNames: (oldState.codexManagedNames || []).filter((n) => n !== 'cxag') };
    fs.writeFileSync(paths.stateFile, JSON.stringify(s, null, 2));
  }

  // What cxag wrote into Codex and Antigravity.
  try {
    const r = removeMarkedBlock(OLD.tomlBegin, OLD.tomlEnd);
    if (r) log(`  Codex config: removed the cxag block${r.backup ? ` (backup: ${r.backup})` : ''}`);
  } catch (e) { log(`  Codex config: could not remove the cxag block (${e.message}); remove it from ${paths.codexConfig} by hand.`); }
  try {
    const md = fs.readFileSync(paths.codexAgentsMd, 'utf8');
    const stripped = stripMdBlock(md, OLD.mdBegin, OLD.mdEnd);
    if (stripped !== md) { fs.writeFileSync(paths.codexAgentsMd, stripped); log('  Codex AGENTS.md: removed the cxag block'); }
  } catch { /* no AGENTS.md */ }
  const plugin = OLD.plugin();
  if (fs.existsSync(path.join(plugin, OLD.pluginMarker))) {
    fs.rmSync(plugin, { recursive: true, force: true });
    log(`  Antigravity: removed the cxag plugin ${plugin}`);
  }
  for (const name of oldState.codexSyncedSkills || []) {
    const marker = path.join(paths.codexSkills, name, OLD.skillMarker);
    if (fs.existsSync(marker)) fs.renameSync(marker, path.join(paths.codexSkills, name, NEW_SKILL_MARKER));
  }

  fs.renameSync(oldStateFile, `${oldStateFile}.moved-to-duet`);
  fs.writeFileSync(path.join(oldHome, 'MOVED-TO-DUET.txt'), [
    `cxag is now called duet; its data is in ${paths.duetHome}.`,
    'This folder is kept because tasks run with isolate may still have their git worktree in jobs/.',
    'Once you have applied or discarded those (duet apply / duet discard), you can delete this folder.',
    '',
  ].join('\n'));
  let open = 0;
  try {
    const db = new DatabaseSync(paths.hubDb, { readOnly: true });
    try {
      open = db.prepare('SELECT meta FROM tasks').all().map((r) => JSON.parse(r.meta).worktree)
        .filter((w) => w && !w.closed && w.path.startsWith(oldHome + path.sep))
        .reduce((set, w) => set.add(w.path), new Set()).size;
    } finally { db.close(); }
  } catch { /* no tasks */ }
  log(`  ${oldHome} is kept${open ? `: ${open} isolated task(s) still have changes waiting there (duet apply / duet discard work as before)` : ''}. You can delete it once nothing there is needed.`);
  return true;
}
