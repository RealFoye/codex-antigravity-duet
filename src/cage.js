// Claude Cage (0.2.8+) adapter: read-only status inspection, strict pre-flight
// validation of authorized shared projects and immutable account/environment bindings,
// safe argv construction (no shell concatenation, never auto-sharing), and active-run
// tracking for server-side anti-recursion.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { paths, ensureDir, pathInside, samePath, execCmdSync, replacePath } from './paths.js';
import { currentProject, isRecognizable, projectMismatch } from './cage-binding.js';
import { cageBinPath, cageExists, resolveClaudePolicy } from './claude-policy.js';
import { hub } from './hub.js';
import { isAlive } from './runner.js';

export { cageBinPath as cageBin, cageExists as cageInstalled };

const realpath = (p) => { try { return fs.realpathSync(p); } catch { return path.resolve(p); } };
const inside = pathInside;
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
    const stdout = execCmdSync(bin, args, {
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

/** Cage's error is an object ({ code, message }); older and simpler answers use a string. */
const errorText = (e, prefer = 'message') => (e && typeof e === 'object' ? e[prefer] || e.code || null : e || null);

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

/** The absolute paths among `values`. */
const absolutePaths = (values) => values.filter((v) => typeof v === 'string' && path.isAbsolute(v.trim())).map((v) => path.resolve(v.trim()));

/**
 * Whether a shared path is now a link, or lies below one. Cage shares physical paths, so such a
 * path was replaced after it was shared. Cage no longer counts the target as shared, and would
 * share it by itself if a task were started there.
 */
function isRelinked(dir) {
  try { return fs.realpathSync(dir) !== dir; } catch { return false; }
}

/** One project entry (an object from `projects` or `project_groups`), or null if it is unusable. */
function readProject(entry) {
  if (!entry || typeof entry !== 'object') return null;
  const lists = [entry.folders, entry.roots].filter(Array.isArray).flat();
  const singles = ['host_path', 'hostPath', 'path', 'dir', 'directory'].map((k) => entry[k]);
  const roots = [...new Set(absolutePaths([entry.workspace, ...lists, ...singles]))];
  if (!roots.length) return null;
  const rawId = entry.id || entry.project_id || entry.workspace_id
    || (typeof entry.workspace === 'string' && !path.isAbsolute(entry.workspace) ? entry.workspace : null);
  return {
    // A path says where a project is, not which one it is.
    id: rawId && !path.isAbsolute(String(rawId)) ? String(rawId) : null,
    name: entry.name || null,
    roots,
    mounted: entry.mounted === undefined ? null : entry.mounted !== false,
    revoked: Boolean(entry.revoked || entry.removed || entry.shared === false || entry.authorized === false),
  };
}

/**
 * The shared projects in one Cage answer, or null if it does not list any kind of projects.
 * Cage 0.2.8 lists the shared folders as plain paths in `projects`, and says in `project_groups`
 * which of them form one project. Other shapes list objects, with or without an ID.
 */
function listProjects(src, { running }) {
  if (!src || typeof src !== 'object') return null;
  const lists = ['projects', 'shared_projects', 'sharedProjects', 'authorized_projects', 'workspaces'].map((k) => src[k]).filter(Array.isArray);
  const groups = Array.isArray(src.project_groups) ? src.project_groups : null;
  if (!lists.length && !groups) return null;

  const entries = lists.flat();
  const objects = entries.map(readProject).filter(Boolean);
  const active = objects.filter((p) => !p.revoked);
  const activeRoots = new Set(active.flatMap((p) => p.roots));
  const revoked = new Set(objects.filter((p) => p.revoked).flatMap((p) => p.roots).filter((r) => !activeRoots.has(r)));
  const single = absolutePaths(entries).filter((r) => !revoked.has(r)).map((r) => ({ id: null, name: null, roots: [r], mounted: null }));
  // A group only ties shared folders together; it does not share anything by itself.
  const shared = lists.length ? new Set([...activeRoots, ...single.flatMap((p) => p.roots)]) : null;
  const grouped = (groups || []).map(readProject).filter((p) => p && !p.revoked)
    .map((p) => ({ ...p, roots: p.roots.filter((r) => !shared || shared.has(r)) }))
    .filter((p) => p.roots.length);

  const failed = new Set(absolutePaths((Array.isArray(src.project_errors) ? src.project_errors : []).map((e) => e?.path)));
  const out = [];
  for (const p of [...grouped, ...active, ...single]) {
    const same = out.find((o) => samePath(o.roots[0], p.roots[0]) && (!o.id || !p.id || o.id === p.id));
    if (same) {
      same.id ||= p.id;
      same.name ||= p.name;
      same.mounted ??= p.mounted;
      for (const r of p.roots) if (!same.roots.includes(r)) same.roots.push(r);
      continue;
    }
    // A plain folder that a group already contains is not a project of its own. Anything else that
    // claims the same folder stays in the list, so that matching finds it ambiguous.
    const plain = !grouped.includes(p) && !p.id && p.roots.length === 1;
    if (!plain || !out.some((o) => o.roots.includes(p.roots[0]))) out.push({ ...p, roots: [...p.roots] });
  }
  return out.map((p) => {
    const usable = p.roots.filter((r) => !isRelinked(r));
    return {
      id: p.id,
      name: p.name || path.basename(p.roots[0]),
      // The project's main folder. Without it, none of the project's folders can be used.
      root: usable.includes(p.roots[0]) ? realpath(p.roots[0]) : null,
      roots: usable.includes(p.roots[0]) ? usable.map(realpath) : [],
      relinked: p.roots.filter((r) => !usable.includes(r)),
      // Without a word about mounts, a project is mounted if the environment runs and Cage reports no error.
      mounted: p.mounted ?? running,
      failed: usable.filter((r) => failed.has(r)).map(realpath),
    };
  });
}

/**
 * The shared projects from Cage's answers. The first answer that lists projects decides what is
 * shared; a later one can only supply an ID that the first one lacks.
 */
function extractProjects(sources, { running }) {
  const answers = sources.map((s) => listProjects(s, { running })).filter(Boolean);
  const projects = answers[0] || [];
  for (const extra of answers.slice(1).flat()) {
    const p = extra.id && extra.root ? projects.find((o) => !o.id && samePath(o.root, extra.root)) : null;
    if (p) p.id = extra.id;
  }
  return projects;
}

/**
 * Tells one login from another under the same Cage account ID (Cage lets the user bind an
 * account to a different login). A one-way digest: the email itself never leaves this function.
 */
function loginKey(id, a) {
  const email = typeof a.email === 'string' ? a.email.trim().toLowerCase() : '';
  if (!id || !email) return null;
  return crypto.createHash('sha256').update(JSON.stringify(['duet-cage-login', id, email, String(a.organization || '').trim()])).digest('hex').slice(0, 24);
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
      loginKey: loginKey(id, a),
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
      projectsListed: false,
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
      projectsListed: false,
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
    || errorText(stJson.error, 'code') === 'account_locked'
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

  const projects = extractProjects([stData, settingsData], { running });
  // Only a real list can show that a folder is no longer shared (a locked or failing Cage sends none).
  const projectsListed = !accountLocked && (Array.isArray(stData.projects) || Array.isArray(stData.project_groups));
  const { accounts, defaultAccount } = extractAccounts(accountsData);
  const hostToolsEnabled = settingsData?.host_tools ?? null;
  const hostPluginsDisabled = Boolean(settingsData?.host_plugins_off && String(settingsData.host_plugins_off).trim());

  let error = null;
  if (accountLocked) error = 'Claude Cage workbench is locked (account_locked). Unlock Cage first.';
  else if (!running || !ready) error = errorText(stJson.error) || stData.reason || 'Claude Cage environment is not running or not ready.';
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
    projectsListed,
    accounts,
    defaultAccount,
    hostToolsEnabled,
    hostPluginsDisabled,
    error,
  };
}

/**
 * Find the authorized shared project containing `dir`, or null. As in Cage, the deepest shared
 * folder decides. `ambiguous`: two different projects claim that same folder.
 */
export function matchAuthorizedProject(projects, dir) {
  if (!dir || !projects?.length) return null;
  const realDir = realpath(dir);
  let best = null;
  for (const p of projects) {
    for (const root of p.roots) {
      if (!inside(realDir, root) || (best && root.length < best.root.length)) continue;
      if (best && root.length === best.root.length) {
        if (best.project !== p) best.ambiguous = true;
      } else {
        best = { project: p, root, ambiguous: false };
      }
    }
  }
  if (!best) return null;
  const p = best.project;
  return {
    id: p.id,
    name: p.name,
    root: best.root,
    workspace: p.root,
    roots: p.roots,
    mounted: p.mounted && !p.failed.includes(best.root),
    ambiguous: best.ambiguous,
    subdir: path.relative(best.root, realDir).split(path.sep).join('/'),
  };
}

/** The shared path containing `dir` that has been replaced by a link since it was shared, or null. */
function relinkedShare(projects, dir) {
  return projects.flatMap((p) => p.relinked).find((r) => dir === r || dir.startsWith(r + path.sep)) || null;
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
 *   (`envKey`, `configPath`, `projectId` or `projectDirectory`, `projectRoot`, `accountId`).
 * - Launch / follow-up / queued run (`expectedBinding`): MUST match immutable `envKey`, the
 *   project (see cage-binding.js), `projectRoot`, and stable `accountId`! Renaming the same
 *   `accountId` continues working; swapping to a different `accountId` with the same name, binding
 *   the account to another login, changing environment/profile, or rebinding the same path to
 *   another project stops and instructs starting a new session.
 * - `resuming`: the run continues an existing Claude session, so it cannot do without a binding.
 */
export function preflightCageTask({ cwd, expectedBinding = null, resuming = false, policy = resolveClaudePolicy(), claudeArgs = [] } = {}) {
  if (policy.corrupt) {
    throw new Error(`Claude task paused: duet configuration is corrupted (${policy.corrupt}).`);
  }
  if (policy.effectiveRuntime !== 'cage') {
    throw new Error(`Cage pre-flight called while Claude runtime is "${policy.effectiveRuntime || 'unset'}".`);
  }
  assertNoUnauthorizedDirArgs(claudeArgs);

  const configuredProfile = policy.cage?.profile || null;
  if ((expectedBinding || resuming) && !hasCageBinding(expectedBinding)) {
    throw new Error('This earlier Cage task is missing immutable binding metadata (environment, project identity, or stable account ID). Start a new task instead; duet will not guess.');
  }
  if (expectedBinding) {
    if (configuredProfile && expectedBinding.configPath && !samePath(configuredProfile, expectedBinding.configPath)) {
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
  const current = currentProject(info, project);
  if (!project) {
    const relinked = relinkedShare(info.projects, resolved);
    if (relinked) {
      throw new Error(`Directory "${resolved}" is not inside any authorized shared project in Claude Cage any more: "${relinked}" was shared as a folder and is now a link to "${realpath(relinked)}". Share the folder it points to in Cage first; Duet refuses to auto-share directories.`);
    }
    throw new Error(`Directory "${resolved}"${realCwd !== resolved ? ` (resolves to "${realCwd}")` : ''} is not inside any authorized shared project in Claude Cage. Add and approve the project in Cage first; Duet refuses to auto-share directories or fall back to another project or native Claude.`);
  }
  if (!project.mounted) {
    throw new Error(`Shared project "${project.name}" (${project.root}) is not currently mounted in Claude Cage. Remount/restart Cage first.`);
  }
  if (project.ambiguous) {
    throw new Error(`More than one shared project in Claude Cage claims "${project.root}"; refusing ambiguous binding. Keep the folder in one project only.`);
  }
  if (!isRecognizable(current)) {
    throw new Error(`Cage reports no ID for the shared project "${project.name}" (${project.root}), and its disk does not provide a folder identity (inode and creation time) to recognize it by; refusing ambiguous binding.`);
  }

  // Validate account binding (manual selectability vs auto-allocation, plus immutable stable ID on continue).
  const configuredAccount = policy.cage?.account || null;
  let account = null;

  if (expectedBinding) {
    const changed = projectMismatch(expectedBinding, current);
    if (changed) {
      const describeId = (id) => (id ? `id="${id}"` : 'no id');
      throw new Error(`Cannot continue task: the Cage project binding changed: ${changed} (original ${describeId(expectedBinding.projectId)} at "${expectedBinding.projectRoot}", current ${describeId(project.id)} at "${project.root}"). Start a new session instead.`);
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
    if (expectedBinding.accountLogin && expectedBinding.accountLogin !== account.loginKey) {
      throw new Error(`Cannot continue task: the Cage account with stable ID "${account.id}" is no longer signed in as the same user. Start a new session instead.`);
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
    projectRoots: project.roots,
    projectDirectory: current.directory,
    realCwd,
    subdir: project.subdir,
    accountId: account.id,
    accountLogin: account.loginKey,
    accountName: account.name,
    // Always invoke Cage by immutable stable account ID, never by mutable display name.
    accountSelector: account.id,
    accountLabel: account.label || account.name || account.id,
    accountKey,
    quotaScope,
  };
}

/** Whether a stored binding names an environment, a project and an account. */
export function hasCageBinding(b) {
  return Boolean(b?.envKey && b.projectRoot && (b.projectId || b.projectDirectory) && b.accountId);
}

/** The part of a pre-flight result that is stored with the task (`meta.cage`). */
export function bindingRecord({ bin, realCwd, ...stored }) {
  return stored;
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

export function registerActiveCageRun(taskId, { projectRoot, projectRoots = null, projectId = null, envKey = null, pid = process.pid, accountId = null } = {}) {
  ensureDir(paths.cageActiveDir);
  const file = path.join(paths.cageActiveDir, `${taskId}.json`);
  const payload = { taskId, projectRoot: projectRoot ? realpath(projectRoot) : null, projectRoots, projectId, envKey, pid, accountId, startedAt: new Date().toISOString() };
  fs.writeFileSync(file + '.tmp', JSON.stringify(payload));
  replacePath(file + '.tmp', file);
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
  // A run can reach every folder of its project, so it counts for each of them.
  const covers = (run) => !target || !run.projectRoot || [run.projectRoot, ...(run.projectRoots || [])].some((r) => samePath(r, target));

  try {
    for (const f of fs.readdirSync(paths.cageActiveDir).filter((x) => x.endsWith('.json'))) {
      const full = path.join(paths.cageActiveDir, f);
      let d;
      try { d = JSON.parse(fs.readFileSync(full, 'utf8')); } catch { continue; }
      if (!isAlive(d.pid)) {
        try { fs.rmSync(full, { force: true }); } catch { /* ignore */ }
        continue;
      }
      if (covers(d)) live.set(d.taskId, d);
    }
  } catch { /* directory does not exist yet */ }

  try {
    for (const t of hub().listTasks({ to: 'claude', status: 'open', limit: 50 })) {
      if (t.meta?.backend !== 'cage') continue;
      const pid = t.meta.runner_pid;
      if (pid && !isAlive(pid)) continue;
      const run = { taskId: t.id, projectRoot: t.meta.cage?.projectRoot || null, projectRoots: t.meta.cage?.projectRoots || null, pid };
      if (covers(run) && !live.has(t.id)) live.set(t.id, run);
    }
  } catch { /* hub unavailable */ }

  return [...live.values()];
}
