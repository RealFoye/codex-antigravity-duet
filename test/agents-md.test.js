// install/uninstall must leave ~/.codex/AGENTS.md exactly as it found it,
// including when it did not exist or held only whitespace.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CLI = path.join(ROOT, 'bin', 'duet.js');
const FAKE_CODEX = path.join(ROOT, 'test', 'fixtures', 'fake-codex.mjs');

function roundTrip(original) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-md-'));
  const file = path.join(home, '.codex', 'AGENTS.md');
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(path.join(home, '.codex', 'config.toml'), 'model = "x"\n');
  if (original !== null) fs.writeFileSync(file, original);
  // Say which agents, and use stand-ins: the result must not depend on what this machine has installed.
  const env = { ...process.env, HOME: home, DUET_CODEX_BIN: FAKE_CODEX, DUET_AGY_BIN: path.join(ROOT, 'test', 'fixtures', 'fake-agy.mjs'), DUET_CLAUDE_BIN: path.join(home, 'no-claude'), DUET_CAGE_BIN: path.join(home, 'no-cage') };
  delete env.CODEX_HOME;
  const run = (...a) => execFileSync(process.execPath, [CLI, ...a], { env, encoding: 'utf8' });
  run('install', '--agents', 'codex,antigravity');
  const installed = fs.readFileSync(file, 'utf8');
  run('install');
  assert.equal(fs.readFileSync(file, 'utf8'), installed, 'install is idempotent');
  run('uninstall');
  const after = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : null;
  fs.rmSync(home, { recursive: true, force: true });
  return { installed, after };
}

test('AGENTS.md that did not exist is removed again', () => {
  const r = roundTrip(null);
  assert.match(r.installed, /^<!-- >>> duet managed block/);
  assert.match(r.installed, /ask_antigravity/);
  assert.equal(r.after, null);
});

test('a whitespace-only AGENTS.md is restored byte for byte', () => {
  assert.equal(roundTrip('\n').after, '\n');
});

test('user rules with blank lines are restored byte for byte', () => {
  const original = '# Rules\n\n\n\nKeep three blank lines above.\n';
  const r = roundTrip(original);
  assert.ok(r.installed.startsWith(original));
  assert.equal(r.after, original);
});
