// Claude Cage (0.2.8+) adapter: read-only status inspection, strict pre-flight
// validation of authorized shared projects and immutable account/environment bindings,
// safe argv construction (no shell concatenation, never auto-sharing), and active-run
// tracking for server-side anti-recursion.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { paths, ensureDir } from './paths.js';
import { cageBinPath, cageExists, resolveClaudePolicy } from './claude-policy.js';
import { hub } from './hub.js';
import { isAlive } from './runner.js';

export { cageBinPath as cageBin, cageExists as cageInstalled };

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = (dir, root) => dir === root || dir.startsWith(root.endsWith(path.sep) ? root : root + path.sep);
const sanitizeScopeKey = (s) => String(s || 'default').toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'default';

const READY_STATUS = /^(ready|ok|active|connected|authenticated|logged_in)$/i;
const BAD_STATUS = /(signed_out|logged_out|unauthenticated|revoked|expired|unlinked|error|failed|suspended|banned|needs_login|pending|setup|disabled|locked)/i;

export function cageConfigPath(profile = null) {
  return profile ? path.resolve(String(profile)) : paths.cageConfig;
}

export function cageEnvKey(configPath) {
  return crypto.createHash('sha256').update(realpath(configPath || paths.cageConfig)).digest('hex').slice(0, 12);
}

/** Build an isolated environment for Cage invocations (no shell, optional profile override). */
export function cageEnv(profile = null, { delegated = false } = {}) {
  const env = { ...process.env };
  if (profile) env.CLAUDE_CAGE_CONFIG = profile;
  if (delegated) env.DUET_DELEGATED = '1';
  return env;
}

/** Run a read-only Cage CLI command without a shell; never throws. */
function runCageReadOnly(bin, args, { profile = null, timeoutMs = 10000 } = {}) {
  try {
    const stdout = execFileSync(bin, args, {
      encoding: 'utf8',
      timeout: timeoutMs,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: cageEnv(profile),
    });
    return { ok: true, code: 0, stdout: stdout || '', stderr: '' };
  } catch (e) {
    return {
      ok: false,
      code: typeof e.status === 'number' ? e.status : -1,
      stdout: (e.stdout || '').toString(),
      stderr: (e.stderr || e.message || '').toString(),
    };
  }
}

function tryJson(text) {
  const s = String(text || '').trim();
  if (!s) return null;
  try { return JSON.parse(s); } catch { /* maybe trailing log lines */ }
  const lines = s.split('\n').map((l) => l.trim()).filter(Boolean).reverse();
  for (const l of lines) {
    if (l.startsWith('{')) { try { return JSON.parse(l); } catch { /* keep trying */ } }
  }
  return null;
}

/** Read Cage CLI version (e.g. "0.2.8"), or null if unavailable. */
export function cageVersion(profile = null) {
  const bin = cageBinPath();
  if (!bin || !fs.existsSync(bin)) return null;
  const r = runCageReadOnly(bin, ['version'], { profile, timeoutMs: 8000 });
  if (!r.ok) return null;
  const line = r.stdout.trim().split('\n')[0] || '';
  const m = line.match(/\d+\.\d+\.\d+(?:[-+][A-Za-z0-9.-]+)?/);
  return m ? m[0] : (line || null);
}

/** Normalize authorized shared project entries from Cage JSON payloads. */
function extractProjects(...sources) {
  const out = [];
  const seen = new Set();
  const pushProject = (entry) => {
    if (!entry) return;
    if (typeof entry === 'string') {
      const root = realpath(entry);
      const key = `${root}|`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push({ id: null, name: path.basename(root), root, roots: [root], mounted: true });
      return;
    }
    if (typeof entry !== 'object') return;
    if (entry.revoked || entry.removed || entry.shared === false || entry.authorized === false) return;
    const rawRoots = [];
    if (Array.isArray(entry.folders)) rawRoots.push(...entry.folders);
    if (Array.isArray(entry.roots)) rawRoots.push(...entry.roots);
    for (const k of ['host_path', 'hostPath', 'path', 'workspace', 'dir', 'directory']) {
      if (typeof entry[k] === 'string' && path.isAbsolute(entry[k].trim())) rawRoots.push(entry[k].trim());
    }
    const roots = [];
    for (const r of rawRoots) {
      if (typeof r !== 'string' || !path.isAbsolute(r)) continue;
      const real = realpath(r);
      if (!roots.includes(real)) roots.push(real);
    }
    if (!roots.length) return;
    const primary = roots[0];
    const id = entry.id || entry.project_id || entry.workspace_id || (typeof entry.workspace === 'string' && !path.isAbsolute(entry.workspace) ? entry.workspace : null);
    const key = `${primary}|${id || ''}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({
      id: id ? String(id) : null,
      name: entry.name || path.basename(primary),
      root: primary,
      roots,
      mounted: entry.mounted !== false,
    });
  };
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    for (const key of ['projects', 'shared_projects', 'sharedProjects', 'authorized_projects', 'workspaces']) {
      if (Array.isArray(src[key])) src[key].forEach(pushProject);
    }
  }
  return out;
}

/**
 * Normalize Cage Claude account entries, stripping all sensitive fields (emails, tokens, secrets).
 * Separates four distinct properties:
 * - `autoAssignable`: participates in Cage automatic scheduling (`enabled !== false`)
 * - `codeLinked`: linked to Claude Code (`code_unlinked !== true`, `code_linked !== false`, etc.)
 * - `statusKnown`: status field is present and recognized (missing status is NEVER assumed ready)
 * - `manualSelectable`: usable when explicitly selected or resuming an existing binding
 *   (requires stable ID + ready status + logged in + Code linked + no conflicting flags;
 *    does NOT require `autoAssignable === true`)
 */
export function extractAccounts(data) {
  const raw = Array.isArray(data?.accounts) ? data.accounts : Array.isArray(data) ? data : [];
  const defaultSel = data?.default_account || data?.active_account || data?.default || null;
  const accounts = [];
  for (const a of raw) {
    if (!a || typeof a !== 'object') continue;
    const idRaw = a.id ?? a.stable_id ?? a.account_id ?? null;
    const id = idRaw != null && String(idRaw).trim() ? String(idRaw).trim() : null;
    const number = a.number != null ? String(a.number).trim() : (a.index != null ? String(a.index).trim() : null);
    const name = a.name || a.cli_name ? String(a.name || a.cli_name).trim() : null;
    const label = String(a.label || name || id || number || 'account');

    const rawStatus = a.claude_code_status ?? a.code_status ?? a.status ?? null;
    const statusStr = rawStatus != null && String(rawStatus).trim() ? String(rawStatus).trim() : null;
    const statusIsReady = Boolean(statusStr && READY_STATUS.test(statusStr));
    const statusIsBad = Boolean(statusStr && BAD_STATUS.test(statusStr));
    const statusKnown = Boolean(statusIsReady || statusIsBad);
    const status = statusStr || 'unknown';

    // Explicit Code link flags: `code_unlinked: true` ALWAYS marks Code unlinked even if status says "ready".
    let codeLinked = null;
    if (a.code_unlinked === true || a.code_linked === false || a.claude_code_linked === false || a.code_ready === false || (statusStr && /unlinked/i.test(statusStr))) {
      codeLinked = false;
    } else if (a.code_unlinked === false || a.code_linked === true || a.claude_code_linked === true || a.code_ready === true) {
      codeLinked = true;
    } else if (statusIsReady && a.logged_in !== false && a.authenticated !== false) {
      codeLinked = true;
    }

    const explicitlyLoggedOut = a.logged_in === false || a.authenticated === false || a.needs_reauth === true || a.expired === true || a.revoked === true || statusIsBad;
    const loggedIn = explicitlyLoggedOut ? false : (statusIsReady || a.logged_in === true || a.authenticated === true) ? true : null;

    // Detect contradictory metadata (e.g. code_unlinked=true paired with code_linked=true, or logged_in=false with status=ready).
    const conflictReasons = [];
    if (a.code_unlinked === true && (a.code_linked === true || a.claude_code_linked === true || a.code_ready === true)) {
      conflictReasons.push('conflicting Claude Code link flags (code_unlinked=true vs code_linked=true)');
    }
    if ((a.logged_in === false || a.authenticated === false || a.needs_reauth === true || a.expired === true || a.revoked === true) && statusIsReady) {
      conflictReasons.push('conflicting login state (unauthenticated/expired flag with ready status)');
    }

    // Automatic allocation participation is controlled by `enabled` in Cage — separate from manual selectability.
    const autoAssignable = a.enabled !== false && a.auto_assign !== false && a.scheduling_enabled !== false;

    let manualReason = null;
    if (!id) manualReason = 'account is missing a stable ID in Cage';
    else if (conflictReasons.length) manualReason = conflictReasons.join('; ');
    else if (codeLinked === false) manualReason = 'account is not linked to Claude Code (code_unlinked)';
    else if (!statusKnown) manualReason = `account status is unknown ("${status}")`;
    else if (loggedIn !== true || !statusIsReady) manualReason = `account is not ready for Claude Code (status: ${status})`;
    else if (codeLinked !== true) manualReason = 'Claude Code link state is unknown';

    const manualSelectable = manualReason === null;
    const isDefault = Boolean(a.is_default || a.default || (defaultSel && [id, name, number].includes(String(defaultSel))));

    accounts.push({
      id,
      number,
      name,
      label,
      status,
      statusKnown,
      loggedIn,
      codeLinked,
      autoAssignable,
      manualSelectable,
      manualReason,
      isDefault,
    });
  }
  return {
    accounts,
    defaultAccount: defaultSel ? String(defaultSel) : (accounts.find((a) => a.isDefault)?.id || accounts.find((a) => a.isDefault)?.name || null),
  };
}

/**
 * Inspect Cage state using read-only commands (`cage agent call status`, `settings.get`,
 * `claude-accounts.get`). Never mutates Cage state, never auto-shares directories, and
 * never returns emails/tokens/secrets.
 */
export function inspectCage({ profile = null } = {}) {
  const bin = cageBinPath();
  const fallbackConfigPath = cageConfigPath(profile);
  if (!bin || !fs.existsSync(bin)) {
    return {
      installed: false,
      bin,
      version: null,
      configPath: fallbackConfigPath,
      envKey: cageEnvKey(fallbackConfigPath),
      reachable: false,
      running: false,
      ready: false,
      accountLocked: false,
      networkOpen: null,
      networkPaused: false,
      networkError: null,
      projects: [],
      accounts: [],
      defaultAccount: null,
      hostToolsEnabled: null,
      hostPluginsDisabled: false,
      error: `Claude Cage (cage) was not found (${bin}).`,
    };
  }

  const version = cageVersion(profile);
  const stRes = runCageReadOnly(bin, ['agent', 'call', 'status'], { profile });
  const stJson = tryJson(stRes.stdout) || tryJson(stRes.stderr);

  if (!stJson) {
    const plain = runCageReadOnly(bin, ['status'], { profile });
    const txt = `${plain.stdout}\n${plain.stderr}`.trim();
    const locked = /account_locked|workbench.*locked|locked/i.test(txt);
    const running = plain.ok && /running|ready/i.test(txt) && !/not running|stopped/i.test(txt);
    return {
      installed: true,
      bin,
      version,
      configPath: fallbackConfigPath,
      envKey: cageEnvKey(fallbackConfigPath),
      reachable: plain.ok,
      running,
      ready: running && !locked,
      accountLocked: locked,
      networkOpen: null,
      networkPaused: /network.*paused/i.test(txt),
      networkError: null,
      projects: [],
      accounts: [],
      defaultAccount: null,
      hostToolsEnabled: null,
      hostPluginsDisabled: false,
      error: stRes.stderr.trim() || txt || 'Could not reach Claude Cage background service.',
    };
  }

  const configPath = stJson.config_path ? path.resolve(String(stJson.config_path)) : fallbackConfigPath;
  const envKey = cageEnvKey(configPath);
  const stData = stJson.data && typeof stJson.data === 'object' ? stJson.data : stJson;
  const accountLocked = Boolean(
    stData.account_locked
    || stData.locked
    || stJson.error === 'account_locked'
    || /account_locked/i.test(String(stJson.message || '')),
  );
  const running = Boolean(stData.vm_running ?? stData.running ?? stData.ready);
  const ready = Boolean((stData.ready ?? running) && !accountLocked);
  const networkOpen = stData.network_open ?? stData.network?.open ?? null;
  const networkPaused = Boolean(stData.network_paused ?? stData.network?.paused ?? false);
  const networkError = stData.network_error || stData.network?.error || null;

  let settingsData = null;
  let accountsData = null;
  if (!accountLocked) {
    const setRes = runCageReadOnly(bin, ['agent', 'call', 'settings.get'], { profile });
    const setJson = tryJson(setRes.stdout);
    settingsData = setJson?.data && typeof setJson.data === 'object' ? setJson.data : setJson;

    const accRes = runCageReadOnly(bin, ['agent', 'call', 'claude-accounts.get'], { profile });
    const accJson = tryJson(accRes.stdout);
    accountsData = accJson?.data && typeof accJson.data === 'object' ? accJson.data : accJson;
  }

  const projects = extractProjects(stData, settingsData);
  const { accounts, defaultAccount } = extractAccounts(accountsData);
  const hostToolsEnabled = settingsData?.host_tools ?? null;
  const hostPluginsDisabled = Boolean(settingsData?.host_plugins_off && String(settingsData.host_plugins_off).trim());

  let error = null;
  if (accountLocked) error = 'Claude Cage workbench is locked (account_locked). Unlock Cage first.';
  else if (!running || !ready) error = stJson.error || stData.reason || 'Claude Cage environment is not running or not ready.';
  else if (networkPaused || networkOpen === false || networkError) {
    error = networkError || (networkPaused ? 'Claude Cage external network is paused.' : 'Claude Cage external network is closed.');
  }

  return {
    installed: true,
    bin,
    version: version || stJson.version || null,
    configPath,
    envKey,
    reachable: true,
    running,
    ready,
    accountLocked,
    networkOpen,
    networkPaused,
    networkError,
    projects,
    accounts,
    defaultAccount,
    hostToolsEnabled,
    hostPluginsDisabled,
    error,
  };
}

/** Find the deepest authorized shared project containing `realDir`, or null. */
export function matchAuthorizedProject(projects, dir) {
  if (!dir || !projects?.length) return null;
  const realDir = realpath(dir);
  let best = null;
  for (const p of projects) {
    for (const root of p.roots || [p.root]) {
      const realRoot = realpath(root);
      if (inside(realDir, realRoot) && (!best || realRoot.length > best.root.length)) {
        best = {
          id: p.id || null,
          name: p.name || path.basename(realRoot),
          root: realRoot,
          mounted: p.mounted !== false,
          subdir: path.relative(realRoot, realDir).split(path.sep).join('/'),
        };
      }
    }
  }
  return best;
}

/** Check whether any Claude CLI args attempt to bypass the bound project directory. */
export function assertNoUnauthorizedDirArgs(args = []) {
  const forbidden = new Set(['--add-dir', '--add-dirs', '--workdir', '--cwd']);
  for (let i = 0; i < args.length; i++) {
    const a = String(args[i] || '');
    const flag = a.includes('=') ? a.slice(0, a.indexOf('=')) : a;
    if (forbidden.has(flag)) {
      throw new Error(`Refusing extra directory flag "${flag}" in Cage mode: Claude Cage tasks may only access the authorized shared project.`);
    }
  }
}

/** Match an initial manual account selector (stable ID, name, or number). Rejects ambiguous hits. */
function findAccountBySelector(accounts, selector) {
  if (!selector) return null;
  const needle = String(selector).trim();
  // Stable ID match takes strict priority.
  const byId = accounts.filter((a) => a.id && a.id === needle);
  if (byId.length === 1) return byId[0];
  if (byId.length > 1) throw new Error(`Ambiguous Cage account ID "${needle}".`);
  const byNameOrNum = accounts.filter((a) => a.name === needle || a.number === needle);
  if (byNameOrNum.length > 1) {
    throw new Error(`Account selector "${needle}" matches multiple Cage accounts (${byNameOrNum.map((a) => a.id || a.name).join(', ')}); pin the stable account ID instead.`);
  }
  return byNameOrNum[0] || null;
}

/**
 * Pre-flight check before launching, continuing, or resuming a queued Claude task in Cage.
 * Strictly read-only, fail-closed, never auto-shares, never falls back to native Claude,
 * Antigravity Claude, home dir, another project, or another account.
 *
 * Binding rules:
 * - First run: may pick by name, number, or stable ID, then pins immutable identity
 *   (`envKey`, `configPath`, `projectId`, `projectRoot`, `accountId`).
 * - Follow-up / queued run (`expectedBinding`): MUST match immutable `envKey`, `projectId`,
 *   `projectRoot`, and stable `accountId`! Renaming the same `accountId` continues working;
 *   swapping to a different `accountId` with the same name, changing environment/profile, or
 *   rebinding the same path to a new `projectId` stops and instructs starting a new session.
 */
export function preflightCageTask({ cwd, expectedBinding = null, policy = resolveClaudePolicy(), claudeArgs = [] } = {}) {
  if (policy.corrupt) {
    throw new Error(`Claude task paused: duet configuration is corrupted (${policy.corrupt}).`);
  }
  if (policy.effectiveRuntime !== 'cage') {
    throw new Error(`Cage pre-flight called while Claude runtime is "${policy.effectiveRuntime || 'unset'}".`);
  }
  assertNoUnauthorizedDirArgs(claudeArgs);

  const configuredProfile = policy.cage?.profile || null;
  if (expectedBinding) {
    if (!expectedBinding.envKey || !expectedBinding.projectRoot || !expectedBinding.projectId || !expectedBinding.accountId) {
      throw new Error('This earlier Cage task is missing immutable binding metadata (environment, project ID, or stable account ID). Start a new task instead; duet will not guess.');
    }
    if (configuredProfile && expectedBinding.configPath && realpath(configuredProfile) !== realpath(expectedBinding.configPath)) {
      throw new Error(`Cannot continue task: duet's configured Cage environment changed (${configuredProfile} vs original ${expectedBinding.configPath}). Start a new session instead.`);
    }
  }

  const profile = configuredProfile || expectedBinding?.profile || null;
  const info = inspectCage({ profile });
  if (!info.installed) {
    throw new Error(`Claude Cage (cage) is not installed (${info.bin}). Install Cage or change Claude runtime with \`node bin/duet.js claude-runtime\`. Duet will not fall back to native Claude or Antigravity.`);
  }
  if (info.accountLocked) {
    throw new Error('Claude Cage workbench is locked. Unlock Cage and try again (Duet will not fall back to native Claude).');
  }
  if (!info.reachable || !info.running || !info.ready) {
    throw new Error(`Claude Cage is not ready (${info.error || 'environment not running'}). Start Cage (e.g. \`cage start\`) and try again (Duet will not fall back to native Claude).`);
  }
  if (info.networkPaused || info.networkOpen === false || info.networkError) {
    throw new Error(`Claude Cage network is unavailable (${info.error || 'network closed'}). Check Cage network settings and try again.`);
  }

  if (expectedBinding && info.envKey !== expectedBinding.envKey) {
    throw new Error('Cannot continue task: Cage environment/profile no longer matches the original binding. Start a new session instead.');
  }

  // Validate cwd strictly against authorized shared projects (never auto-share or fall back).
  if (!cwd || !String(cwd).trim()) {
    throw new Error('Cage Claude tasks require an explicit cwd inside an authorized shared project (refusing to fall back to the home directory or default environment).');
  }
  const resolved = path.resolve(String(cwd));
  if (!fs.existsSync(resolved)) {
    throw new Error(`Task directory does not exist: ${resolved}`);
  }
  if (!fs.statSync(resolved).isDirectory()) {
    throw new Error(`Task cwd is not a directory: ${resolved}`);
  }
  const realCwd = fs.realpathSync(resolved);
  const project = matchAuthorizedProject(info.projects, realCwd);
  if (!project) {
    throw new Error(`Directory "${resolved}"${realCwd !== resolved ? ` (resolves to "${realCwd}")` : ''} is not inside any authorized shared project in Claude Cage. Add and approve the project in Cage first; Duet refuses to auto-share directories or fall back to another project or native Claude.`);
  }
  if (!project.mounted) {
    throw new Error(`Shared project "${project.name}" (${project.root}) is not currently mounted in Claude Cage. Remount/restart Cage first.`);
  }
  if (!project.id) {
    throw new Error(`Authorized shared project "${project.name}" (${project.root}) is missing a stable project ID from Cage; refusing ambiguous binding.`);
  }

  // Validate account binding (manual selectability vs auto-allocation, plus immutable stable ID on continue).
  const configuredAccount = policy.cage?.account || null;
  let account = null;

  if (expectedBinding) {
    if (realpath(expectedBinding.projectRoot) !== project.root || expectedBinding.projectId !== project.id) {
      throw new Error(`Cannot continue task: the Cage project binding changed (original id="${expectedBinding.projectId}" at "${expectedBinding.projectRoot}", current id="${project.id}" at "${project.root}"). Start a new session instead.`);
    }

    // Strict lookup by immutable stable account ID ONLY — never falls back to matching by mutable name.
    account = info.accounts.find((a) => a.id === expectedBinding.accountId) || null;
    if (!account) {
      throw new Error(`Cannot continue task: the original Cage account (stable ID "${expectedBinding.accountId}") is no longer present in Cage (a renamed or different account with the same name cannot take over an existing session). Start a new session instead.`);
    }
    if (configuredAccount) {
      const configuredMatch = findAccountBySelector(info.accounts, configuredAccount);
      if (!configuredMatch || configuredMatch.id !== expectedBinding.accountId) {
        throw new Error(`Cannot continue task: duet's configured Cage account ("${configuredAccount}") does not resolve to the original stable account ID "${expectedBinding.accountId}". Start a new session in the new account instead.`);
      }
    }
    if (!account.manualSelectable) {
      throw new Error(`Cannot continue task: the original Cage account "${account.label}" (ID "${account.id}") is not usable for Claude Code (${account.manualReason}). Start a new session after fixing the account.`);
    }
  } else if (configuredAccount) {
    account = findAccountBySelector(info.accounts, configuredAccount);
    if (!account) {
      throw new Error(`Configured Cage account "${configuredAccount}" was not found in Cage. Check \`cage account list\` and update with \`node bin/duet.js claude-runtime cage --cage-account <name-or-id>\` (refusing to fall back to another account or native Claude).`);
    }
    if (!account.manualSelectable) {
      throw new Error(`Configured Cage account "${configuredAccount}" (ID "${account.id || 'unknown'}") cannot run Claude Code: ${account.manualReason}. Fix the account inside Cage or choose another account (refusing to fall back).`);
    }
  } else {
    // Unpinned selection: only accounts eligible for BOTH Claude Code AND automatic allocation.
    const eligible = info.accounts.filter((a) => a.manualSelectable && a.autoAssignable);
    if (!eligible.length) {
      const manualOnly = info.accounts.filter((a) => a.manualSelectable && !a.autoAssignable);
      if (manualOnly.length) {
        const names = manualOnly.map((a) => a.name || a.id).join(', ');
        throw new Error(`No Cage Claude account participates in automatic allocation, though manual-only account(s) are ready (${names}). Select one explicitly with \`node bin/duet.js claude-runtime cage --cage-account <name-or-id>\`.`);
      }
      const details = info.accounts.map((a) => `${a.label}: ${a.manualReason}`).join('; ');
      throw new Error(`No usable Claude Code account was found in Claude Cage${details ? ` (${details})` : ''}. Sign in and link Claude Code inside Cage first.`);
    }
    if (eligible.length > 1) {
      const choices = eligible.map((a) => (a.name ? `${a.name} (${a.id})` : a.id)).join(', ');
      throw new Error(`Multiple Cage Claude accounts are eligible for auto-allocation (${choices}), and no account is pinned in duet. Select one explicitly with \`node bin/duet.js claude-runtime cage --cage-account <name-or-id>\` (refusing to guess or silently fall back).`);
    }
    account = eligible[0];
  }

  const accountKey = sanitizeScopeKey(account.id);
  const quotaScope = `cage:${info.envKey}:${accountKey}`;

  return {
    bin: info.bin,
    version: info.version,
    profile,
    configPath: info.configPath,
    envKey: info.envKey,
    projectId: project.id,
    projectName: project.name,
    projectRoot: project.root,
    realCwd,
    subdir: project.subdir,
    accountId: account.id,
    accountName: account.name,
    // Always invoke Cage by immutable stable account ID, never by mutable display name.
    accountSelector: account.id,
    accountLabel: account.label || account.name || account.id,
    accountKey,
    quotaScope,
  };
}

/**
 * Build the safe argv / cwd / env to run Claude Code inside Cage.
 * Always passes the immutable stable `accountId` to `cage account run`.
 * Never passes `"cage claude"` as a single binary and never uses a shell.
 */
export function buildCageClaudeLaunch(claudeArgs, binding) {
  assertNoUnauthorizedDirArgs(claudeArgs);
  if (!binding.accountId) {
    throw new Error('Cannot launch Cage Claude task without a pinned stable account ID.');
  }
  const safeClaudeArgs = [
    ...claudeArgs,
    '--disallowedTools', 'mcp__duet-host-bridge',
    '--disallowedTools', 'mcp__duet-host-bridge__duet',
  ];
  const args = ['account', 'run', binding.accountId, '--', ...safeClaudeArgs];
  return {
    bin: binding.bin,
    args,
    cwd: binding.realCwd,
    env: cageEnv(binding.profile, { delegated: true }),
  };
}

// ---- active delegated Cage run registry (server-side anti-recursion) -------------------

export function registerActiveCageRun(taskId, { projectRoot, projectId = null, envKey = null, pid = process.pid, accountId = null } = {}) {
  ensureDir(paths.cageActiveDir);
  const file = path.join(paths.cageActiveDir, `${taskId}.json`);
  const payload = { taskId, projectRoot: projectRoot ? realpath(projectRoot) : null, projectId, envKey, pid, accountId, startedAt: new Date().toISOString() };
  fs.writeFileSync(file + '.tmp', JSON.stringify(payload));
  fs.renameSync(file + '.tmp', file);
}

export function unregisterActiveCageRun(taskId) {
  try { fs.rmSync(path.join(paths.cageActiveDir, `${taskId}.json`), { force: true }); } catch { /* already gone */ }
}

/**
 * Return currently live Duet-delegated Cage runs (for `projectRoot`, or any project if omitted).
 * Checks both the active-run lock directory and open tasks in hub.db, pruning dead runner PIDs.
 */
export function activeCageRuns(projectRoot = null) {
  const target = projectRoot ? realpath(projectRoot) : null;
  const live = new Map();

  try {
    for (const f of fs.readdirSync(paths.cageActiveDir).filter((x) => x.endsWith('.json'))) {
      const full = path.join(paths.cageActiveDir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
      if (!isAlive(d.pid)) {
        try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
        continue;
      }
      if (!target || !d.projectRoot || realpath(d.projectRoot) === target) {
        live.set(d.taskId, d);
      }
    }
  } catch { /* directory does not exist yet */ }

  try {
    for (const t of hub().listTasks({ to: 'claude', status: 'open', limit: 50 })) {
      if (t.meta?.backend !== 'cage') continue;
      const pid = t.meta.runner_pid;
      if (pid && !isAlive(pid)) continue;
      const root = t.meta.cage?.projectRoot ? realpath(t.meta.cage.projectRoot) : null;
      if (!target || !root || root === target) {
        if (!live.has(t.id)) live.set(t.id, { taskId: t.id, projectRoot: root, pid });
      }
    }
  } catch { /* hub unavailable */ }

  return [...live.values()];
}
