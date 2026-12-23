// Git helpers for review loops: record exactly what a delegated agent changed,
// and optionally run it in a separate worktree so nothing reaches the project
// until the delegating agent (or the user) accepts it.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { realpathNative, IS_WIN } from './paths.js';

const MAX_BUF = 64 * 1024 * 1024;

function git(cwd, args, { allowExit1 = false } = {}) {
  try {
    // Windows: worktrees lie deeper than the project, so paths may pass 260 characters; and the
    // background runner has no console, so without windowsHide every git call would open one.
    return execFileSync('git', [...(IS_WIN ? ['-c', 'core.longpaths=true'] : []), '-C', cwd, ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: MAX_BUF, windowsHide: true });
  } catch (e) {
    // `git diff --no-index` exits 1 when the files differ; that is a result, not an error.
    if (allowExit1 && e.status === 1) return e.stdout;
    throw new Error(`git ${args[0]} failed: ${(e.stderr || e.message).toString().trim().split('\n')[0]}`);
  }
}

export function repoRoot(dir) {
  try { return realpathNative(git(dir, ['rev-parse', '--show-toplevel']).trim()); } catch { return null; }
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

// Git normally quotes Unicode names and reports just the destination of a rename.
// A scope check needs raw paths, including the removed source.
const changedNames = (root, base, cached = false) =>
  git(root, ['diff', ...(cached ? ['--cached'] : []), '--name-only', '-z', '--no-renames', base, '--']).split('\0').filter(Boolean);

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
  const names = [...changedNames(root, snap.base), ...created];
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
  // git reports the real path (expanding Windows 8.3 short paths like RUNNER~1); resolve both natively before comparing.
  const realRoot = realpathNative(root);
  const rel = path.relative(realRoot, realpathNative(path.resolve(dir)));
  if (rel.startsWith('..') || path.isAbsolute(rel)) throw new Error(`Could not place ${dir} inside its repository ${root}.`);
  git(realRoot, ['worktree', 'add', '--detach', dest, 'HEAD']);
  const cwd = path.join(dest, rel);
  fs.mkdirSync(cwd, { recursive: true }); // the folder may hold only untracked files, so the checkout lacks it
  return { root: realRoot, path: dest, cwd, base: git(dest, ['rev-parse', 'HEAD']).trim() };
}

/** The full proposal since isolation, including commits and any later uncommitted edits. */
export function worktreeChanges(wt) {
  // HEAD may have moved. Guessing it as the base could make apply delete a non-empty proposal.
  if (!/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(wt.base)) {
    throw new Error(`Cannot identify the original commit. The worktree is kept at ${wt.path} for manual review.`);
  }
  git(wt.path, ['add', '-A']); // the worktree's own index, not the project's
  const diff = git(wt.path, ['diff', '--cached', '--binary', wt.base, '--']);
  const files = git(wt.path, ['diff', '--cached', '--stat=100', wt.base, '--']).trimEnd().split('\n').filter(Boolean);
  if (files.length) files.pop();
  const names = changedNames(wt.path, wt.base, true);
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
