// Acceptance checks: a test / build / lint command that duet runs itself once a task has
// finished, so "the agent says it is done" can be told apart from "it works". The command
// runs in Codex's sandbox: it can write only inside the task's folder, and has no network.
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { parseCommand } from './readonly-cmd.js';
import { codexBin, spawnCmd, spawnCmdSync, stopProcessTree, unwrapNpmCmdShim, which } from './paths.js';
import { hub } from './hub.js';
import { tail } from './runner.js';

// Commands that check work rather than change things elsewhere. The sandbox is what keeps a
// check from doing harm; this list keeps it to what checks are for.
export const BUILTIN_CHECKS = [
  'npm test', 'npm t', 'npm run', 'pnpm test', 'pnpm run', 'yarn test', 'yarn run', 'bun test', 'bun run',
  'node --test', 'npx tsc', 'npx vitest', 'npx jest', 'npx eslint', 'npx mocha', 'tsc', 'vitest', 'jest', 'eslint',
  'pytest', 'python -m pytest', 'python3 -m pytest', 'python -m unittest', 'python3 -m unittest',
  'python -m mypy', 'python3 -m mypy', 'mypy', 'ruff check', 'uv run pytest',
  'go test', 'go vet', 'go build', 'cargo test', 'cargo check', 'cargo build', 'cargo clippy',
  'swift test', 'swift build', 'make test', 'make check', 'dotnet test', 'dotnet build',
  'mvn test', 'mvn verify', 'gradle test', 'gradle check', './gradlew test', './gradlew check',
];
const TIMEOUT_MS = () => (Number(process.env.DUET_CHECK_TIMEOUT_SEC) || 600) * 1000;

/** Command prefixes a check may start with: the built-in ones plus those the user added. */
export function allowedChecks() {
  return [...BUILTIN_CHECKS, ...(hub().getPref('check_allow') || [])];
}

export function setAllowedChecks(extra) {
  hub().setPref('check_allow', [...new Set(extra.map((s) => s.trim()).filter(Boolean))]);
}

/** The argv of a check command, or throws saying why it is not accepted. */
export function parseCheck(cmd) {
  const segments = typeof cmd === 'string' && cmd.trim() ? parseCommand(cmd.trim()) : null;
  if (!segments || segments.length !== 1) {
    throw new Error(`check must be one plain command, like "npm test" or "pytest -q" (no |, &&, ;, $(…), backticks or redirections into files). Got: ${JSON.stringify(cmd)}`);
  }
  const words = segments[0];
  const joined = words.join(' ');
  if (!allowedChecks().some((p) => joined === p || joined.startsWith(p + ' '))) {
    throw new Error(`check "${cmd}" is not a test, build or lint command duet runs. Allowed: ${BUILTIN_CHECKS.join(', ')}. (The user can allow more with: duet checks allow "<command prefix>")`);
  }
  return words;
}

/**
 * The argv that starts a check inside the sandbox. On Windows npm, npx, tsc, gradlew … are .cmd or
 * .bat files, which Codex cannot start by itself: run the script behind an npm shim with node, and
 * the others with cmd.exe. Throws if cmd.exe would read an argument as something else.
 */
export function checkArgv(argv, dir, { platform = process.platform, env = process.env, nodeExe = process.execPath } = {}) {
  if (platform !== 'win32') return argv;
  const [name, ...args] = argv;
  const slashed = name.replace(/\\/g, '/');
  const found = slashed.includes('/')
    ? which(path.posix.basename(slashed), { platform, env: { ...env, PATH: path.resolve(dir, path.posix.dirname(slashed)) } })
    : which(name, { platform, env });
  if (!/\.(cmd|bat)$/i.test(found || '')) return argv;
  const shim = unwrapNpmCmdShim(found, { nodeExe });
  if (shim) return [shim.cmd, ...shim.prefixArgs, ...args];
  const odd = [name, ...args].find((a, i) => /["%^&|<>()!\r\n\0]/.test(a) || (i === 0 && /\s/.test(a)));
  if (odd !== undefined) throw new Error(`"${odd}" cannot be passed safely to ${path.basename(found)} on Windows; put the command in a script (such as one in package.json) and check that`);
  return ['cmd.exe', '/d', '/v:off', '/s', '/c', slashed.replace(/\//g, '\\'), ...args];
}

let sandboxOk = null;
/** Whether this Codex can run a command in its sandbox (`codex sandbox -P :workspace`). */
function sandboxAvailable(dir) {
  if (sandboxOk === null) {
    const r = spawnCmdSync(codexBin(), ['sandbox', '-P', ':workspace', '-C', dir, '--', process.execPath, '-e', ''], { encoding: 'utf8', timeout: 30000 });
    sandboxOk = r.status === 0;
  }
  return sandboxOk;
}

const gitStatus = (dir) => {
  const r = spawnSync('git', ['-C', dir, 'status', '--porcelain', '--untracked-files=all'], { encoding: 'utf8', windowsHide: true });
  return r.status === 0 ? r.stdout : null;
};

/**
 * Run a task's check in `dir`. Returns {command, ran, ok, exit, seconds, output, note}.
 * ran=false (with a note) when it could not run safely.
 */
export async function runCheck(command, dir) {
  const envLabel = `host/${process.platform}`;
  const argv = parseCheck(command);
  if (!fs.existsSync(dir)) return { command, ran: false, env: envLabel, note: `the folder ${dir} is gone` };
  const toRun = checkArgv(argv, dir);
  if (!sandboxAvailable(dir)) {
    return { command, ran: false, env: envLabel, note: `not run: this Codex (${codexBin()}) cannot run commands in its sandbox (\`codex sandbox\`); update Codex` };
  }
  const before = gitStatus(dir);
  const start = Date.now();
  const { code, output, timedOut } = await new Promise((resolve) => {
    let out = '';
    // CI=1 keeps test runners from waiting for input; NODE_TEST_CONTEXT would make `node --test` skip its files.
    const env = { ...process.env, CI: '1' };
    delete env.NODE_TEST_CONTEXT;
    const child = spawnCmd(codexBin(), ['sandbox', '-P', ':workspace', '-C', dir, '--', ...toRun], { cwd: dir, env });
    const add = (c) => { out = (out + c).slice(-20000); };
    child.stdout.setEncoding('utf8').on('data', add);
    child.stderr.setEncoding('utf8').on('data', add);
    const timer = setTimeout(() => { stopProcessTree(child.pid, { forceAfterMs: 0 }); resolve({ code: null, output: out, timedOut: true }); }, TIMEOUT_MS());
    child.on('error', (e) => { clearTimeout(timer); resolve({ code: null, output: `${out}\n${e.message}` }); });
    child.on('close', (c) => { clearTimeout(timer); resolve({ code: c, output: out }); });
  });
  const after = gitStatus(dir);
  const changed = before !== null && after !== null && before !== after;
  return {
    command,
    ran: true,
    ok: code === 0,
    exit: code,
    env: envLabel,
    seconds: Math.round((Date.now() - start) / 100) / 10,
    output: tail(output, 40),
    note: [timedOut && `stopped after ${TIMEOUT_MS() / 1000}s`, changed && 'the check itself changed files in the folder (see git status)'].filter(Boolean).join('; ') || null,
  };
}

/** The check's part of a task result. */
export function formatCheck(c) {
  if (!c) return '';
  const where = c.env ? ` [env: ${c.env}]` : '';
  if (!c.ran) return `\n\n[duet check] \`${c.command}\`: ${c.note}${where}`;
  const head = `[duet check] \`${c.command}\` ${c.ok ? 'PASSED' : 'FAILED'} (exit ${c.exit ?? 'none'}, ${c.seconds}s, in Codex's sandbox: no network, writes only in the folder)${where}${c.note ? `; ${c.note}` : ''}`;
  return `\n\n${head}\n\`\`\`text\n${c.output.trim() || '(no output)'}\n\`\`\``;
}

/** Run the task's check, if it has one, in the folder it worked in. Returns {text, meta}. */
export async function checkTask(task, dir) {
  if (!task.options?.check) return { text: '', meta: null };
  let c;
  try { c = await runCheck(task.options.check, dir); } catch (e) { c = { command: task.options.check, ran: false, note: `not run: ${e.message}` }; }
  return { text: formatCheck(c), meta: c };
}
