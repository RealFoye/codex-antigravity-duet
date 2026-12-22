// Cross-platform Windows compatibility unit tests (run on macOS, Linux, and Windows).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which, unwrapNpmCmdShim, quoteCmdArg, resolveExec, pathInside, samePath } from '../src/paths.js';

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-wincompat-'));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));

test('Windows which() prefers PATHEXT executables (.exe/.cmd) over extensionless POSIX stubs', () => {
  const binDir = path.join(tmp, 'npm-bin');
  fs.mkdirSync(binDir, { recursive: true });
  // npm on Windows writes both an extensionless bash shim (`codex`) and `codex.cmd`.
  fs.writeFileSync(path.join(binDir, 'codex'), '#!/bin/sh\necho bash\n');
  fs.writeFileSync(path.join(binDir, 'codex.cmd'), '@echo off\r\necho cmd\r\n');

  const hit = which('codex', {
    platform: 'win32',
    env: { PATH: binDir, PATHEXT: '.COM;.EXE;.BAT;.CMD' },
  });
  assert.equal(hit, path.join(binDir, 'codex.cmd'));
});

test('unwrapNpmCmdShim() unwraps standard npm cmd-shim directly to node + script without cmd.exe', () => {
  const binDir = path.join(tmp, 'shim-dir');
  const modDir = path.join(binDir, 'node_modules', '@example', 'cli');
  fs.mkdirSync(modDir, { recursive: true });
  const cliJs = path.join(modDir, 'cli.js');
  fs.writeFileSync(cliJs, 'console.log("ok");\n');

  const cmdPath = path.join(binDir, 'claude.cmd');
  fs.writeFileSync(cmdPath, [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\node.exe" (',
    '  SET "_prog=%dp0%\\node.exe"',
    ') ELSE (',
    '  SET "_prog=node"',
    ')',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  --no-warnings "%dp0%\\node_modules\\@example\\cli\\cli.js" %*',
    '',
  ].join('\r\n'));

  const unwrapped = unwrapNpmCmdShim(cmdPath, { nodeExe: 'C:\\Program Files\\nodejs\\node.exe' });
  assert.deepEqual(unwrapped, {
    cmd: 'C:\\Program Files\\nodejs\\node.exe',
    prefixArgs: ['--no-warnings', cliJs],
  });

  // Multiline arguments & JSON payloads pass straight through node without cmd.exe truncation!
  const exec = resolveExec(cmdPath, ['mcp', 'add-json', '{"a":"line1\nline2"}'], {
    platform: 'win32',
    nodeExe: 'C:\\Program Files\\nodejs\\node.exe',
  });
  assert.equal(exec.cmd, 'C:\\Program Files\\nodejs\\node.exe');
  assert.deepEqual(exec.args, ['--no-warnings', cliJs, 'mcp', 'add-json', '{"a":"line1\nline2"}']);
});

test('resolveExec() on Windows routes .mjs to node, escapes generic .cmd safely, and blocks newline injection', () => {
  const mjs = resolveExec('C:\\repo\\fake-codex.mjs', ['--version'], {
    platform: 'win32',
    nodeExe: 'C:\\nodejs\\node.exe',
  });
  assert.equal(mjs.cmd, 'C:\\nodejs\\node.exe');
  assert.deepEqual(mjs.args, ['C:\\repo\\fake-codex.mjs', '--version']);

  const genericBat = path.join(tmp, 'custom.cmd');
  fs.writeFileSync(genericBat, '@echo off\r\necho custom %*\r\n');
  const batExec = resolveExec(genericBat, ['hello & whoami', '%PATH%'], { platform: 'win32' });
  assert.match(batExec.cmd, /cmd\.exe$/i);
  assert.equal(batExec.opts.windowsVerbatimArguments, true);
  assert.equal(batExec.args[0], '/d');
  assert.equal(batExec.args[1], '/s');
  assert.equal(batExec.args[2], '/c');
  assert.match(batExec.args[3], /\^&/);
  assert.match(batExec.args[3], /\^%/);

  assert.throws(() => quoteCmdArg('line1\nwhoami'), /newline or NUL/);
  assert.throws(() => quoteCmdArg('bad\0byte'), /newline or NUL/);
});

test('pathInside() and samePath() match project boundaries cleanly', () => {
  const root = path.join(tmp, 'proj-root');
  const sub = path.join(root, 'nested', 'dir');
  const sibling = path.join(tmp, 'proj-root-2');
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(sibling, { recursive: true });
  assert.equal(samePath(root, root), true);
  assert.equal(pathInside(root, root), true);
  assert.equal(pathInside(sub, root), true);
  assert.equal(pathInside(sibling, root), false);
});
