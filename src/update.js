// `duet update`: get the newest duet from GitHub and put it to use. No app needs a restart: the
// duet servers the apps run (the shim) run every call with the code on disk, so they use the new
// version from their next call. `--check` only says whether there is one.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { PROJECT_ROOT, CLI_PATH, spawnCmdSync } from './paths.js';

const git = (...args) => spawnSync('git', ['-C', PROJECT_ROOT, ...args], { encoding: 'utf8' });
const versionAt = (ref) => { try { return JSON.parse(git('show', `${ref}:package.json`).stdout).version; } catch { return null; } };
const newer = (a, b) => { const x = String(a).split('.').map(Number); const y = String(b).split('.').map(Number); for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0); return false; };

/** What changed between two versions, from CHANGELOG.md: each version's heading and the titles of its points. */
export function changesBetween(changelog, from, to) {
  const out = [];
  for (const block of String(changelog).replace(/\r\n/g, '\n').split(/^## /m).slice(1)) {
    const version = block.match(/^([\d.]+)/)?.[1];
    if (!version || !newer(version, from) || newer(version, to)) continue;
    const titles = [...block.split(/^中文/m)[0].matchAll(/^- \*\*([^*]+)\*\*/gm)].map((m) => `  - ${m[1].replace(/[.:]$/, '')}`);
    out.push(`${block.split('\n')[0].trim()}`, ...titles);
  }
  return out;
}

export function update({ check = false } = {}, log = console.log) {
  if (!fs.existsSync(path.join(PROJECT_ROOT, '.git'))) {
    throw new Error(`${PROJECT_ROOT} is not a git clone, so duet cannot update itself. Get the new version with git clone https://github.com/RealFoye/codex-antigravity-duet.git and run node bin/duet.js install in it.`);
  }
  if (git('rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}').status !== 0) {
    throw new Error('This copy of duet does not follow a branch on GitHub, so it cannot tell where to update from.');
  }
  const fetched = git('fetch', '--quiet');
  if (fetched.status !== 0) throw new Error(`Could not reach GitHub to look for updates: ${fetched.stderr.trim()}`);
  const behind = Number(git('rev-list', '--count', 'HEAD..@{u}').stdout.trim()) || 0;
  const ahead = Number(git('rev-list', '--count', '@{u}..HEAD').stdout.trim()) || 0;
  const now = versionAt('HEAD');
  const next = versionAt('@{u}');
  if (!behind) { log(`duet is up to date (${now}).`); return { updated: false }; }
  const notes = changesBetween(git('show', '@{u}:CHANGELOG.md').stdout, now, next);
  if (check) {
    log(`An update is available: ${now} → ${next} (${behind} new commit${behind > 1 ? 's' : ''}).`);
    if (notes.length) log(notes.join('\n'));
    log('Get it with: node bin/duet.js update');
    return { available: true, from: now, to: next };
  }
  if (ahead) throw new Error(`This copy has ${ahead} commit(s) of its own that are not on GitHub, so it is not updated automatically. Update it by hand (git pull).`);
  const dirty = git('status', '--porcelain', '--untracked-files=no').stdout.trim();
  if (dirty) throw new Error(`This copy has local changes to duet's files, so it is not updated automatically:\n${dirty}\nCommit or undo them first, or update by hand (git pull).`);

  const before = git('rev-parse', 'HEAD').stdout.trim();
  const pulled = git('pull', '--ff-only', '--quiet');
  if (pulled.status !== 0) throw new Error(`git pull failed: ${pulled.stderr.trim()}`);
  log(`Updated duet ${now} → ${next}.`);
  if (git('diff', '--quiet', before, 'HEAD', '--', 'package-lock.json').status !== 0) {
    log('Dependencies changed: npm ci');
    const r = spawnCmdSync('npm', ['ci', '--no-audit', '--no-fund'], { cwd: PROJECT_ROOT, stdio: 'inherit' });
    if (r.status !== 0) throw new Error('npm ci failed; run it by hand in the duet folder, then node bin/duet.js install.');
  }
  // Refresh what install wrote, and check, with the new code (this process still has the old one).
  const run = (...a) => spawnSync(process.execPath, ['--disable-warning=ExperimentalWarning', CLI_PATH, ...a], { stdio: 'inherit' });
  const installed = run('install');
  if (installed.status !== 0) throw new Error('node bin/duet.js install failed after the update; see above.');
  log('');
  const verified = run('verify');
  if (notes.length) log(`\nWhat changed:\n${notes.join('\n')}`);
  log('\nApps that already run duet use the new version from their next duet call. No restart is needed, unless verify says so above.');
  return { updated: true, from: now, to: next, verified: verified.status === 0 };
}
