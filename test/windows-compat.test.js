// Cross-platform Windows compatibility unit tests (run on macOS, Linux, and Windows).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { which, unwrapNpmCmdShim, quoteCmdArg, resolveExec, pathInside, samePath, hostPath, replacePath } from '../src/paths.js';
import { isReadOnlyCommand, parseCommand } from '../src/readonly-cmd.js';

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

// These modules look up HOME when they load, so they are loaded only once it is the temporary one.
async function withTempHome(load) {
  Object.assign(process.env, { HOME: tmp, DUET_HOME: path.join(tmp, '.duet') });
  return load();
}

test('a folder written the Git Bash way is the Windows folder', () => {
  assert.equal(hostPath('/c/Users/me/app', 'win32'), 'C:/Users/me/app');
  assert.equal(hostPath('/d', 'win32'), 'D:/');
  for (const p of ['C:\\Users\\me', '/code/app', 'src', undefined]) assert.equal(hostPath(p, 'win32'), p);
  assert.equal(hostPath('/c/Users/me/app', 'darwin'), '/c/Users/me/app');
});

test('replacing a file that is open elsewhere is tried again on Windows only, and gives up in the end', () => {
  const failing = (times, code) => { let n = 0; const f = () => { n += 1; if (n <= times) throw Object.assign(new Error(code), { code }); }; f.calls = () => n; return f; };
  const busy = failing(2, 'EPERM');
  replacePath('a', 'b', { platform: 'win32', rename: busy });
  assert.equal(busy.calls(), 3);
  const mac = failing(1, 'EPERM');
  assert.throws(() => replacePath('a', 'b', { platform: 'darwin', rename: mac }), /EPERM/);
  assert.equal(mac.calls(), 1);
  assert.throws(() => replacePath('a', 'b', { platform: 'win32', rename: failing(1, 'ENOENT') }), /ENOENT/);
  assert.throws(() => replacePath('a', 'b', { platform: 'win32', rename: failing(99, 'EBUSY') }), /EBUSY/);
});

test('checks: .cmd and .bat tools start through cmd.exe or node inside the sandbox', async () => {
  const { checkArgv } = await withTempHome(() => import('../src/check.js'));
  const bin = path.join(tmp, 'check-bin');
  const proj = path.join(tmp, 'check-proj');
  fs.mkdirSync(path.join(bin, 'node_modules', 'typescript'), { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(bin, 'npm.cmd'), '@echo off\r\n');
  fs.writeFileSync(path.join(bin, 'pytest.exe'), '');
  const tsc = path.join(bin, 'node_modules', 'typescript', 'tsc.js');
  fs.writeFileSync(tsc, '');
  fs.writeFileSync(path.join(bin, 'tsc.cmd'), 'SET dp0=%~dp0\r\n"%_prog%"  "%dp0%\\node_modules\\typescript\\tsc.js" %*\r\n');
  fs.writeFileSync(path.join(proj, 'gradlew'), '#!/bin/sh\n');
  fs.writeFileSync(path.join(proj, 'gradlew.bat'), '@echo off\r\n');
  const win = (...argv) => checkArgv(argv, proj, { platform: 'win32', env: { PATH: bin }, nodeExe: 'node.exe' });
  assert.deepEqual(win('npm', 'run', 'test:unit'), ['cmd.exe', '/d', '/v:off', '/s', '/c', 'npm', 'run', 'test:unit']);
  assert.deepEqual(win('./gradlew', 'test'), ['cmd.exe', '/d', '/v:off', '/s', '/c', '.\\gradlew', 'test']);
  assert.deepEqual(win('tsc', '--noEmit', '-p', 'a & b'), ['node.exe', tsc, '--noEmit', '-p', 'a & b']);
  assert.deepEqual(win('pytest', '-q'), ['pytest', '-q']);
  for (const arg of ['a&calc', '%PATH%', 'x" & calc', 'a^b', 'a>b', '!PATH!']) assert.throws(() => win('npm', 'test', arg), /cannot be passed safely to npm\.cmd/, arg);
  assert.deepEqual(checkArgv(['npm', 'test'], proj, { platform: 'darwin', env: { PATH: bin } }), ['npm', 'test']);
});

test('the wait command starts in PowerShell, cmd and Git Bash', async () => {
  const { awaitCommand } = await withTempHome(() => import('../src/tasks.js'));
  const node = path.join(tmp, 'Program Files', 'node.exe');
  const cmd = (from_agent, opts) => awaitCommand({ id: 't_1', from_agent }, { node, onPath: null, ...opts });
  assert.match(cmd('codex', { platform: 'win32', onPath: node }), /^node --disable-warning=ExperimentalWarning ".*duet\.js" await t_1$/);
  assert.ok(cmd('codex', { platform: 'win32' }).startsWith(`& "${node}" `), 'PowerShell');
  assert.ok(cmd('claude', { platform: 'win32' }).startsWith(`"${node}" `), 'Git Bash');
  assert.ok(cmd('codex', { platform: 'darwin', onPath: node }).startsWith(`"${node}" `), 'unchanged elsewhere');
});

test('read-only commands on Windows: a backslash is part of a path, and what one shell would run is refused', () => {
  const ok = (cmd, platform = 'win32') => isReadOnlyCommand(cmd, { platform });
  for (const cmd of [
    'Get-Content C:\\Users\\me\\app\\a.js', 'type "src\\a b.js"', 'C:\\Windows\\System32\\findstr.exe /n TODO src\\*.js',
    'Select-String -Pattern "x|y" src\\a.js', "Select-String -Pattern 'to do' src\\a.js", 'Get-Content a.txt 2>$null', 'dir 2> $null | findstr x', 'dir src\r\ntype a.txt', 'git -C C:\\code\\app log --oneline', 'Get-ChildItem -Recurse .\\src | Select-Object Name',
  ]) assert.equal(ok(cmd), true, cmd);
  for (const cmd of [
    'echo "a\\" ; Remove-Item x ; echo "b" "', // text for Bash, a command for PowerShell
    'echo "a" \\" ; rm x ; echo \\" "b"', // the other way round
    'echo ^"a & del x ^"', "echo 'a & del x'", "echo 'a|del,x'", "echo 'a|calc'", "echo '\"' \"|del x\"", 'echo "&" %CMDCMDLINE:~9,1% del x', // cmd
    'echo hi\rRemove-Item x', 'echo "hi\rRemove-Item x"', 'echo "hi\nRemove-Item x"', 'echo <# " #> ; Remove-Item x #"', // line ends and comments
    'find . \\-delete', "git log 'x --output=f y'", 'sort ^/o out in', 'uniq a \\\ncat', 'del/type a.txt', '.\\ls', // what Git Bash drops, and cmd splits
    'dir > $nullx',
    'echo "a\u201d ; Remove-Item x ; echo \u201cb"', // curly quotes
    'sort /o out.txt in.txt', 'sort.exe /OUTPUT out.txt in.txt', 'type a.txt > b.txt', 'Remove-Item src\\a.js', 'dir; del x',
  ]) assert.equal(ok(cmd), false, cmd);
  assert.deepEqual(parseCommand('pytest tests\\unit\\a.py', { platform: 'win32' }), [['pytest', 'tests\\unit\\a.py']]);
  assert.equal(ok('sort /opt/list.txt', 'linux'), true);
  assert.equal(ok('grep "a\\"b" file', 'linux'), true);
});

test('servers inside the Codex app for Windows are not copied to Antigravity', async () => {
  const { codexToAntigravity } = await withTempHome(() => import('../src/sync.js'));
  for (const command of ['C:\\Users\\me\\AppData\\Local\\Programs\\Codex\\resources\\x.exe', 'C:\\Program Files\\WindowsApps\\OpenAI.Codex_1\\x.exe', '.\\x.exe']) {
    assert.match(codexToAntigravity('x', { command }).skip || '', /inside the Codex app/, command);
  }
  assert.ok(codexToAntigravity('x', { command: 'C:\\tools\\x.exe' }).def);
});
