// Which Cage project a task or session belongs to, and whether it is still that project later.
// Both directions (host -> Cage and Cage -> host) use the rules in this file.
//
// - Cage reports a project ID: the ID decides. A path rebound to another ID is another project.
// - Cage reports no ID (every release up to 0.2.8): its answer lists paths only, and removing a
//   project and adding the same path again gives a byte-identical answer. A path is therefore
//   never taken as proof. The project is recognized by the folder itself (inode and creation
//   time, which a replacement folder at the same path does not share) and by duet's own record
//   that no check has seen the folder unshared since.
//
// Known gap without an ID: when the very same folder is unshared and shared again between two
// checks, duet cannot tell. Old tasks then keep working in that folder, and only there.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { samePath } from './paths.js';
import { hub } from './hub.js';

/**
 * The identity of the folder that is at `dir` now, or null if the filesystem cannot give one.
 * The device number is left out on purpose: macOS may renumber volumes at every restart.
 */
export function folderKey(dir) {
  try {
    const st = fs.statSync(dir, { bigint: true });
    if (!st.isDirectory() || st.ino <= 0n || st.birthtimeNs <= 0n) return null;
    return `${st.ino}:${st.birthtimeNs}`;
  } catch { return null; }
}

/**
 * Update duet's record of the folders Cage shares without an ID, and return it:
 * { [path]: { key, since } }. `since` is a random mark made when duet first saw the folder
 * shared. It is dropped as soon as a check finds the folder unshared or replaced, so tasks from
 * before that stay cut off after the path is shared again. It is duet's own note, not a Cage ID.
 */
function recordShared(info) {
  const folders = new Map();
  for (const p of info.projects) {
    if (!p.id) for (const root of p.roots) folders.set(root, folderKey(root));
  }
  return hub().updatePref(`cage.shared.${info.envKey}`, (before) => {
    const now = {};
    for (const [root, key] of folders) {
      const old = before?.[root];
      // A folder that is missing right now (an unplugged disk) was not unshared.
      now[root] = old && (key === null || key === old.key) ? old : { key, since: crypto.randomUUID() };
    }
    return now;
  });
}

/**
 * The project `match` (from matchAuthorizedProject) as it is right now, to store with a task or
 * compare with a stored one. Call it on every check, also when nothing matched: that is how duet
 * notices that a folder was unshared.
 */
export function currentProject(info, match) {
  const shared = info.projectsListed ? recordShared(info) : {};
  if (!match) return null;
  const folder = (dir) => ({ path: dir, key: folderKey(dir), since: shared[dir]?.since || null });
  return {
    id: match.id,
    root: match.root,
    roots: match.roots,
    directory: match.id ? null : {
      workspace: folder(match.workspace),
      root: folder(match.root),
      folders: match.roots.map(folder),
    },
  };
}

/** Whether duet can recognize this project again later. */
export function isRecognizable(project) {
  const d = project.directory;
  return Boolean(project.id || (d.root.key && d.root.since && d.workspace.key && d.workspace.since));
}

const sameFolder = (a, b) => Boolean(a?.key && a.since && a.key === b?.key && a.since === b.since && samePath(a.path, b.path));

/**
 * Why `stored` ({ projectId, projectRoot, projectDirectory } of a task or session) is not the
 * project `current`, or null if it is the same one.
 * - `anyFolder`: accept a stored root that is another folder of the same project (viewing only).
 */
export function projectMismatch(stored, current, { anyFolder = false } = {}) {
  const roots = anyFolder ? current.roots : [current.root];
  if (!stored?.projectRoot || !roots.some((r) => samePath(r, stored.projectRoot))) return 'it belongs to another folder';
  if (stored.projectId || current.id) {
    return stored.projectId === current.id ? null : 'Cage reports a different project ID for this path';
  }
  const was = stored.projectDirectory;
  const is = current.directory;
  if (!was) return 'it was stored without any proof of which project it belonged to';
  if (!sameFolder(was.workspace, is.workspace)) return 'the project folder was replaced, unshared, or moved to another project';
  if (!is.folders.some((f) => sameFolder(was.root, f))) return 'the folder was replaced, unshared, or moved to another project';
  // Continuing an old Claude session opens every folder of the project to it. (Only host -> Cage
  // tasks store the list; Cage -> host tasks never leave their own folder.)
  // A folder without an identity right now is a known one only if its path was in the list (say, on
  // an unplugged disk) and it stayed shared since.
  const known = (f) => was.folders.some((w) => (f.key ? sameFolder(w, f) : Boolean(f.since) && w.since === f.since && samePath(w.path, f.path)));
  const added = was.folders ? is.folders.find((f) => !known(f)) : null;
  return added ? `the project now also contains ${added.path}` : null;
}
