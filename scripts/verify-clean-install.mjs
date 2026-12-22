#!/usr/bin/env node
// Clean-install check: does duet install and work for someone who just got the code?
// Copies what would be committed (or, with --head, the last commit) into a temporary folder,
// then installs it from scratch and runs the tests, the privacy check, `install` and `verify`
// there, with a temporary HOME and stand-in codex / agy, so nothing on this machine is touched.
//   node scripts/verify-clean-install.mjs [--head] [--keep]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveExec, samePath } from '../src/paths.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Format failure output so earlier test failures are never hidden behind a passing tail.
 * Extracts TAP `not ok` blocks (with their YAML diagnostics) and spec-reporter `failing tests:`
 * sections, then appends the trailing summary lines.
 */
export function formatFailureOutput(raw) {
  const lines = String(raw || '').trim().split(/\r?\n/);
  if (lines.length <= 60) return lines.join('\n');

  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    if (/^\s*not ok\b/.test(lines[i])) {
      const start = i > 0 && /^\s*# Subtest:/.test(lines[i - 1]) ? i - 1 : i;
      const baseIndent = lines[i].match(/^(\s*)/)[1].length;
      let end = i;
      if (end + 1 < lines.length && /^\s*---/.test(lines[end + 1])) {
        end += 1;
        while (end + 1 < lines.length && !/^\s*\.\.\.\s*$/.test(lines[end])) end += 1;
      } else {
        while (end + 1 < lines.length && lines[end + 1].match(/^(\s*)/)[1].length > baseIndent) end += 1;
      }
      blocks.push(lines.slice(start, end + 1).join('\n'));
      i = end;
    }
  }

  const specIdx = lines.findIndex((l) => /^\s*✖ failing tests:/.test(l));
  if (specIdx >= 0) {
    blocks.push(lines.slice(specIdx).join('\n'));
  }

  if (!blocks.length) return lines.slice(-60).join('\n');

  const failedLines = blocks.join('\n\n').split('\n');
  const capped = failedLines.length > 180
    ? [...failedLines.slice(0, 180), `... (${failedLines.length - 180} more failure lines truncated)`]
    : failedLines;
  const tail = lines.slice(-30);
  return ['--- failing tests ---', ...capped, '', '--- tail ---', ...tail].join('\n');
}

function main() {
  const args = new Set(process.argv.slice(2));
  const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-clean-install-'));
  const COPY = path.join(TMP, 'codex-antigravity-duet');
  const HOME = path.join(TMP, 'home');

  function finish(ok) {
    if (args.has('--keep')) console.log(`\nKept: ${TMP}`);
    else fs.rmSync(TMP, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    console.log(ok ? '\nClean install: PASS' : '\nClean install: FAIL');
    process.exit(ok ? 0 : 1);
  }

  function run(label, cmd, cmdArgs, { cwd = COPY, env = process.env, input } = {}) {
    const start = Date.now();
    const resolved = resolveExec(cmd, cmdArgs);
    const r = spawnSync(resolved.cmd, resolved.args, { ...resolved.opts, cwd, env, input, encoding: input ? undefined : 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const secs = ((Date.now() - start) / 1000).toFixed(1);
    if (r.status !== 0) {
      const out = formatFailureOutput(`${r.stdout || ''}${r.stderr || ''}`);
      console.log(`  FAIL  ${label} (${secs}s)\n${out.replace(/^/gm, '        ')}`);
      finish(false);
    }
    console.log(`  OK    ${label} (${secs}s)`);
    return r.stdout;
  }

  console.log(`Clean install of ${args.has('--head') ? 'the last commit' : 'what would be committed'}\n`);

  // 1. The code, as someone else would get it.
  let tree = 'HEAD';
  if (!args.has('--head')) {
    // A throwaway index with everything `git add -A` would stage; the real index is untouched.
    const index = path.join(TMP, 'index');
    const gitEnv = { ...process.env, GIT_INDEX_FILE: index };
    spawnSync('git', ['read-tree', 'HEAD'], { cwd: ROOT, env: gitEnv });
    run('collect what would be committed', 'git', ['add', '-A'], { cwd: ROOT, env: gitEnv });
    tree = run('write it as a tree', 'git', ['write-tree'], { cwd: ROOT, env: gitEnv }).trim();
  }
  const archive = spawnSync('git', ['archive', '--format=tar', tree], { cwd: ROOT, maxBuffer: 256 * 1024 * 1024 });
  if (archive.status !== 0) { console.log(`  FAIL  git archive: ${archive.stderr}`); finish(false); }
  fs.mkdirSync(COPY, { recursive: true });
  run('unpack into a temporary folder', 'tar', ['-xf', '-'], { input: archive.stdout });

  // 2. Install from scratch, and the project's own checks.
  run('npm ci', 'npm', ['ci', '--no-audit', '--no-fund']);
  run('npm test (includes the privacy check)', 'npm', ['test']);

  // 3. Install duet and verify it, in a throwaway HOME with stand-in codex and agy.
  fs.mkdirSync(path.join(HOME, '.codex'), { recursive: true });
  fs.writeFileSync(path.join(HOME, '.codex', 'config.toml'), 'model = "x"\n');
  const env = {
    ...process.env,
    HOME,
    USERPROFILE: HOME,
    DUET_CODEX_BIN: path.join(COPY, 'test', 'fixtures', 'fake-codex.mjs'),
    DUET_AGY_BIN: path.join(COPY, 'test', 'fixtures', 'fake-agy.mjs'),
    DUET_AG_DAEMON_DIR: path.join(TMP, 'no-app'),
    DUET_CLAUDE_BIN: path.join(TMP, 'no-claude'),
    DUET_CAGE_BIN: path.join(TMP, 'no-cage'),
  };
  for (const k of ['CODEX_HOME', 'DUET_HOME', 'DUET_DELEGATED', 'NODE_TEST_CONTEXT']) delete env[k];
  run('duet install', process.execPath, ['bin/duet.js', 'install'], { env });
  const verify = run('duet verify', process.execPath, ['bin/duet.js', 'verify'], { env });
  if (!/Result: PASS/.test(verify)) { console.log(verify); finish(false); }
  finish(true);
}

if (samePath(path.resolve(process.argv[1] || ''), fileURLToPath(import.meta.url))) {
  main();
}
