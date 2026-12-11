// Git helpers for review loops: record exactly what a delegated agent changed,
// and optionally run it in a separate worktree so nothing reaches the project
// until the delegating agent (or the user) accepts it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const MAX_BUF = 64 * 1024 * 1024;

function git(cwd, args, { allowExit1 = false } = {}) {
  try {
    return execFileSync('git', ['-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_BUF });
  } catch (e) {
    // `git diff --no-index` exits 1 when the files differ; that is a result, not an error.
    if (allowExit1 && e.status === 1) return e.stdout;
    throw new Error(`git ${args[0]} failed: ${(e.stderr || e.message).toString().trim().split('\n')[0]}`);
  }
}

export function repoRoot(dir) {
  try { return git(dir, ['rev-parse', '--show-toplevel']).trim(); } catch { return null; }
}

function hasCommits(root) {
  try { git(root, ['rev-parse', '--verify', 'HEAD']); return true; } catch { return false; }
}

const untracked = (dir) => git(dir, ['ls-files', '--others', '--exclude-standard', '-z']).split('\0').filter(Boolean);

/**
 * Remember the folder's current state, so we can later show only what the agent
 * changed. `git stash create` records tracked changes as a dangling commit without
 * touching the working tree, the index or any ref.
 */
export function snapshot(dir) {
  const root = repoRoot(dir);
  if (!root || !hasCommits(root)) return null;
  const stash = git(root, ['stash', 'create']).trim();
  return { root, base: stash || git(root, ['rev-parse', 'HEAD']).trim(), untracked: untracked(root) };
}

/** Changes since `snap`: changed tracked files plus files the agent created. */
export function changesSince(snap) {
  const { root } = snap;
  const before = new Set(snap.untracked);
  const created = untracked(root).filter((f) => !before.has(f));
  let diff = git(root, ['diff', '--binary', snap.base, '--']);
  const stat = git(root, ['diff', '--stat=100', snap.base, '--']).trimEnd().split('\n').filter(Boolean);
  if (stat.length) stat.pop(); // drop the "N files changed" summary; we print our own list
  for (const f of created) {
    diff += git(root, ['diff', '--no-index', '--binary', '--', '/dev/null', f], { allowExit1: true });
    stat.push(` ${f} (new file)`);
  }
  const names = [...git(root, ['diff', '--name-only', snap.base, '--']).split('\n').filter(Boolean), ...created];
  return { diff, files: stat.map((l) => l.trim()), names, root };
}

// ---- worktrees ----------------------------------------------------------------

/** Create a detached worktree of the project's HEAD for one task chain. */
export function createWorktree(dir, dest) {
  const root = repoRoot(dir);
  const noCopies = 'Do not copy the project somewhere else to work around this: the result would not land in the project. '
    + 'Instead ask the user to make it a git repository with a first commit (git init, git add -A, git commit), '
    + 'or hand the task over with allow_edits instead of isolate (edits go straight into the folder).';
  if (!root) throw new Error(`isolate needs a git repository, and ${dir} is not inside one. ${noCopies}`);
  if (!hasCommits(root)) throw new Error(`isolate needs at least one commit in ${root}. ${noCopies}`);
  // git reports the real path; resolve symlinks (e.g. /var -> /private/var) before comparing.
  const rel = path.relative(root, fs.realpathSync(path.resolve(dir)));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Could not place ${dir} inside its repository ${root}.`);
  git(root, ['worktree', 'add', '--detach', dest, 'HEAD']);
  const cwd = path.join(dest, rel);
  fs.mkdirSync(cwd, { recursive: true }); // the folder may hold only untracked files, so the checkout lacks it
  return { root, path: dest, cwd, base: git(dest, ['rev-parse', 'HEAD']).trim() };
}

/** Everything the agent changed in the worktree, as one patch against the worktree's HEAD. */
export function worktreeChanges(wt) {
  git(wt.path, ['add', '-A']); // the worktree's own index, not the project's
  const diff = git(wt.path, ['diff', '--cached', '--binary', 'HEAD']);
  const files = git(wt.path, ['diff', '--cached', '--stat=100', 'HEAD']).trimEnd().split('\n').filter(Boolean);
  if (files.length) files.pop();
  const names = git(wt.path, ['diff', '--cached', '--name-only', 'HEAD']).split('\n').filter(Boolean);
  return { diff, files: files.map((l) => l.trim()), names, root: wt.path };
}

/**
 * Apply a worktree's changes to the project's working tree (not its index), then
 * remove the worktree. If the patch does not apply cleanly, nothing is changed.
 */
export function applyWorktree(wt) {
  const { diff } = worktreeChanges(wt);
  if (!diff.trim()) { removeWorktree(wt); return { applied: false, empty: true }; }
  const patch = path.join(path.dirname(wt.path), 'apply.patch');
  fs.writeFileSync(patch, diff);
  try {
    git(wt.root, ['apply', '--check', '--whitespace=nowarn', patch]);
  } catch (e) {
    throw new Error(`The changes no longer apply cleanly to ${wt.root} (it changed since the task started): ${e.message}. The worktree is kept at ${wt.path}; the patch is ${patch}.`);
  }
  git(wt.root, ['apply', '--whitespace=nowarn', patch]);
  removeWorktree(wt);
  return { applied: true, patch };
}

export function removeWorktree(wt) {
  try { git(wt.root, ['worktree', 'remove', '--force', wt.path]); } catch { /* already gone */ }
  try { git(wt.root, ['worktree', 'prune']); } catch { /* best effort */ }
}
