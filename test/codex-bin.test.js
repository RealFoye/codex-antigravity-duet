// codexBin() should pick the newest codex among PATH and the Codex.app bundle.
// Uses fake binaries only; the real Codex is never run.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const IS_WIN = process.platform === 'win32';

function fakeCodex(dir, version) {
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, IS_WIN ? 'codex.cmd' : 'codex');
  if (IS_WIN) {
    fs.writeFileSync(f, `@echo off\r\necho codex-cli ${version}\r\n`);
  } else {
    fs.writeFileSync(f, `#!/bin/sh\necho "codex-cli ${version}"\n`);
    fs.chmodSync(f, 0o755);
  }
  return f;
}

// Each case runs in a fresh process because codexBin() caches its answer.
function pick({ pathVersion, appVersion }) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-bin-'));
  const onPath = pathVersion && fakeCodex(path.join(tmp, 'path-bin'), pathVersion);
  const app = appVersion ? fakeCodex(path.join(tmp, 'app'), appVersion) : path.join(tmp, 'missing', IS_WIN ? 'codex.cmd' : 'codex');
  const env = IS_WIN
    ? {
      HOME: tmp,
      SystemRoot: process.env.SystemRoot,
      ComSpec: process.env.ComSpec,
      PATHEXT: process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD',
      PATH: `${path.join(tmp, 'path-bin')}${path.delimiter}${process.env.PATH || process.env.Path || ''}`,
      DUET_CODEX_APP_BIN: app,
    }
    : { HOME: tmp, PATH: `${path.join(tmp, 'path-bin')}:/usr/bin:/bin`, DUET_CODEX_APP_BIN: app };
  const pathsUrl = pathToFileURL(path.join(ROOT, 'src', 'paths.js')).href;
  const out = execFileSync(process.execPath, ['--input-type=module', '-e',
    `import { codexBin } from ${JSON.stringify(pathsUrl)}; console.log(codexBin());`], { env, encoding: 'utf8' }).trim();
  fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  return { out, onPath, app };
}

test('prefers the app-bundled CLI when it is newer', () => {
  const r = pick({ pathVersion: '0.142.4', appVersion: '0.144.2' });
  assert.equal(r.out, r.app);
});

test('prefers the PATH CLI when it is newer', () => {
  const r = pick({ pathVersion: '0.150.0', appVersion: '0.144.2' });
  assert.equal(r.out, r.onPath);
});

test('compares versions numerically, not as strings', () => {
  const r = pick({ pathVersion: '0.99.0', appVersion: '0.100.0' });
  assert.equal(r.out, r.app);
});

test('works with only one of them installed', () => {
  const onlyPath = pick({ pathVersion: '0.1.0' });
  assert.equal(onlyPath.out, onlyPath.onPath);
  const r = pick({ appVersion: '0.2.0' });
  assert.equal(r.out, r.app);
});
