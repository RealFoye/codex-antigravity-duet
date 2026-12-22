// Single source of truth for where Claude Code runs (native | cage | off) and
// whether Antigravity's Claude models may be used as an independent provider.
//
// Core invariants:
// - User-level persisted choice in ~/.duet/state.json takes precedence over detection,
//   project files, tool arguments, and child processes.
// - Detecting an executable on disk OR finding a legacy ~/.claude.json / claudeMcpAdded
//   registration trace NEVER substitutes for an explicit user runtime choice.
// - Before a runtime choice is confirmed, neither native `claude` nor `cage` is invoked.
// - In `native` mode: Cage is never probed or executed.
// - In `cage` mode: native `claude` is never probed or executed, and Antigravity Claude
//   models / fallbacks are blocked.
// - In `off` mode: neither native `claude` nor Cage is probed or executed, and
//   Antigravity Claude models / fallbacks are blocked.
// - If state.json is corrupted or invalid: fail closed for Claude while keeping
//   Codex <-> Antigravity (non-Claude models) working.
import fs from 'node:fs';
import path from 'node:path';
import { which, home, IS_WIN } from './paths.js';
import { loadState, saveState, CLAUDE_RUNTIMES } from './state.js';
import { hub } from './hub.js';

export { CLAUDE_RUNTIMES };

export const CLAUDE_MODEL_RE = /(^|[-_\s/])(claude|sonnet|opus|haiku|fable)([-_\s/.\d]|$)/i;

/** Whether a model slug or display name refers to a Claude model. */
export function isClaudeModelName(name) {
  if (!name) return false;
  return CLAUDE_MODEL_RE.test(String(name));
}

/** Path where native Claude Code CLI would live (does not execute it). */
export function nativeClaudeBin() {
  if (process.env.DUET_CLAUDE_BIN) return process.env.DUET_CLAUDE_BIN;
  const found = which('claude');
  if (found) return found;
  if (IS_WIN) {
    const cands = [
      path.join(home(), '.local', 'bin', 'claude.exe'),
      process.env.APPDATA ? path.join(process.env.APPDATA, 'npm', 'claude.cmd') : '',
    ].filter(Boolean);
    return cands.find((p) => fs.existsSync(p)) || cands[0];
  }
  return path.join(home(), '.local', 'bin', 'claude');
}

/** Pure existence check for native Claude CLI (does not execute it). */
export function nativeClaudeExists() {
  const bin = nativeClaudeBin();
  return Boolean(bin && fs.existsSync(bin));
}

/** Path where Cage CLI would live (does not execute it). */
export function cageBinPath() {
  if (process.env.DUET_CAGE_BIN) return process.env.DUET_CAGE_BIN;
  const found = which('cage');
  if (found) return found;
  if (IS_WIN) {
    const cands = [
      path.join(home(), '.local', 'bin', 'cage.exe'),
      process.env.LOCALAPPDATA ? path.join(process.env.LOCALAPPDATA, 'Programs', 'Cage', 'cage.exe') : '',
      process.env.ProgramFiles ? path.join(process.env.ProgramFiles, 'Cage', 'cage.exe') : '',
    ].filter(Boolean);
    return cands.find((p) => fs.existsSync(p)) || cands[0];
  }
  return path.join(home(), '.local', 'bin', 'cage');
}

/** Pure existence check for Cage CLI (does not execute it). */
export function cageExists() {
  const bin = cageBinPath();
  return Boolean(bin && fs.existsSync(bin));
}

/** Read hub pref safely without throwing if hub cannot be opened. */
function safeGetPref(key) {
  try { return hub().getPref(key); } catch { return null; }
}

/**
 * Resolve the effective Claude policy from user-level state.
 * Never executes external binaries.
 *
 * Distinguishes three states cleanly:
 * 1. Explicit user choice (`claudeCode.runtime = 'native' | 'cage' | 'off'`).
 * 2. Legacy upgrade with genuine explicit native preference (`claudeMcpAdded` +
 *    saved `model.claude.via === 'claude-code'`) on a machine without Cage -> migrated native.
 *    If only a legacy MCP registration trace (`claudeMcpAdded` / `bridge.claude`) exists
 *    without explicit model preference, OR if Cage is also present on the machine,
 *    treat as unconfirmed (`ambiguous: true`, `effectiveRuntime: null`) and do not invoke
 *    native `claude` or `cage` until the user explicitly chooses.
 * 3. Unconfigured machine with binaries merely detected on disk -> `effectiveRuntime: null`,
 *    never infers `native` or `cage` from binary presence alone.
 */
export function resolveClaudePolicy(state = loadState(), { checkPref = true } = {}) {
  if (state._corrupt) {
    return {
      corrupt: state._corrupt,
      configuredRuntime: null,
      effectiveRuntime: 'off',
      explicit: false,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: false,
      cage: { account: null, profile: null, pluginInstalled: false, verifiedAt: null },
      source: null,
      claudeEnabled: false,
    };
  }

  const cc = state.claudeCode || {};
  const configuredRuntime = cc.runtime || null;
  const cage = {
    account: cc.cage?.account || null,
    profile: cc.cage?.profile || null,
    pluginInstalled: Boolean(cc.cage?.pluginInstalled),
    verifiedAt: cc.cage?.verifiedAt || null,
  };

  // 1. User made an explicit runtime choice: native | cage | off.
  if (configuredRuntime === 'cage') {
    return {
      corrupt: null,
      configuredRuntime: 'cage',
      effectiveRuntime: 'cage',
      explicit: true,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: false,
      cage,
      source: cc.source || 'explicit',
      claudeEnabled: Boolean(state.bridge?.claude),
    };
  }

  if (configuredRuntime === 'off') {
    return {
      corrupt: null,
      configuredRuntime: 'off',
      effectiveRuntime: 'off',
      explicit: true,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: false,
      cage,
      source: cc.source || 'explicit',
      claudeEnabled: false,
    };
  }

  if (configuredRuntime === 'native') {
    return {
      corrupt: null,
      configuredRuntime: 'native',
      effectiveRuntime: 'native',
      explicit: true,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: cc.allowAntigravityClaude !== false,
      cage,
      source: cc.source || 'explicit',
      claudeEnabled: Boolean(state.bridge?.claude),
    };
  }

  // 2. No explicit claudeCode.runtime saved yet (fresh setup or upgrade from <= 0.8.1).
  const savedChoice = checkPref ? safeGetPref('model.claude') : null;
  const allowAgClaude = cc.allowAntigravityClaude !== false;
  const hasCage = cageExists();

  // Genuine legacy native user: had native MCP registered AND explicitly picked `via: 'claude-code'`
  // in the model chooser, AND Cage is not also present on this machine.
  const hasLegacyTrace = Boolean(state.bridge?.claude || state.claudeMcpAdded);
  const hasExplicitNativePref = Boolean(savedChoice?.via === 'claude-code');

  if (hasLegacyTrace && state.claudeMcpAdded && hasExplicitNativePref && cc.source !== 'legacy-auto' && !hasCage) {
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: 'native',
      explicit: true,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: allowAgClaude,
      cage,
      source: 'migrated-explicit',
      claudeEnabled: Boolean(state.bridge?.claude),
    };
  }

  // Legacy registration trace (`bridge.claude` or `claudeMcpAdded`) without an unambiguous
  // explicit runtime choice (or with Cage now installed): pause until confirmed; never run `claude`.
  if (hasLegacyTrace || cc.source === 'legacy-auto') {
    const why = hasCage
      ? 'A legacy Claude Code installation trace was found alongside Claude Cage, without a saved runtime choice.'
      : 'A legacy Claude Code registration trace was found without an explicit runtime choice.';
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: null,
      explicit: false,
      ambiguous: true,
      ambiguousReason: `${why} Confirm where Claude Code should run before invoking Claude: \`node bin/duet.js claude-runtime native --yes\`, \`node bin/duet.js claude-runtime cage --yes\`, or \`node bin/duet.js claude-runtime off --yes\`.`,
      allowAntigravityClaude: allowAgClaude && savedChoice?.via === 'antigravity' && !hasCage,
      cage,
      source: cc.source || 'legacy-trace',
      claudeEnabled: Boolean(state.bridge?.claude),
    };
  }

  // Existing user who explicitly selected Claude via Antigravity (without Claude Code installed).
  if (!state.bridge?.claude && savedChoice?.via === 'antigravity') {
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: null,
      explicit: false,
      ambiguous: false,
      ambiguousReason: null,
      allowAntigravityClaude: allowAgClaude,
      cage,
      source: null,
      claudeEnabled: false,
    };
  }

  // 3. Unconfigured machine: binary detection on disk NEVER counts as a user choice.
  const hasNative = nativeClaudeExists();
  if (hasNative && hasCage) {
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: null,
      explicit: false,
      ambiguous: true,
      ambiguousReason: 'Both native Claude Code and Claude Cage are detected on this machine, and no runtime has been chosen yet. Choose explicitly: `node bin/duet.js claude-runtime native --yes`, `node bin/duet.js claude-runtime cage --yes`, or `node bin/duet.js claude-runtime off --yes`.',
      allowAntigravityClaude: allowAgClaude,
      cage,
      source: null,
      claudeEnabled: false,
    };
  }

  if (hasCage) {
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: null,
      explicit: false,
      ambiguous: true,
      ambiguousReason: 'Claude Cage is detected, but no Claude Code runtime has been chosen yet. Choose explicitly with `node bin/duet.js claude-runtime cage --yes` (or `--claude-runtime cage`), or disable with `--claude-runtime off`.',
      allowAntigravityClaude: allowAgClaude,
      cage,
      source: null,
      claudeEnabled: false,
    };
  }

  if (hasNative) {
    return {
      corrupt: null,
      configuredRuntime: null,
      effectiveRuntime: null,
      explicit: false,
      ambiguous: true,
      ambiguousReason: 'Native Claude Code is detected on disk, but no Claude Code runtime has been chosen yet (detection is not consent). Choose explicitly with `node bin/duet.js claude-runtime native --yes` (or `--claude-runtime native`), `cage`, or `off`.',
      allowAntigravityClaude: allowAgClaude,
      cage,
      source: null,
      claudeEnabled: false,
    };
  }

  // Neither native Claude nor Cage exists.
  return {
    corrupt: null,
    configuredRuntime: null,
    effectiveRuntime: null,
    explicit: false,
    ambiguous: false,
    ambiguousReason: null,
    allowAntigravityClaude: allowAgClaude,
    cage,
    source: null,
    claudeEnabled: false,
  };
}

/** Whether Antigravity may run Claude models (direct choice, alias, fallback, or Codex->Claude via Antigravity). */
export function antigravityClaudeAllowed(state = loadState()) {
  return resolveClaudePolicy(state).allowAntigravityClaude;
}

/** Throw a clear error if a model name is a Claude model while Antigravity Claude is disallowed. */
export function assertAntigravityModelAllowed(model, state = loadState()) {
  if (!model) return;
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt) {
    if (isClaudeModelName(model)) throw new Error(`Claude models inside Antigravity are paused because duet's configuration is corrupted: ${policy.corrupt}`);
    return;
  }
  if (!policy.allowAntigravityClaude && isClaudeModelName(model)) {
    const why = policy.effectiveRuntime === 'cage'
      ? 'Claude Code runtime is set to Cage (Antigravity Claude models cannot substitute for Cage)'
      : policy.effectiveRuntime === 'off'
        ? 'Claude is disabled (claudeCode.runtime = off)'
        : 'Antigravity Claude models are disabled in your duet settings';
    throw new Error(`Model "${model}" is a Claude model inside Antigravity, which is blocked because ${why}. Choose a non-Claude Antigravity model instead.`);
  }
}

/** List open (queued / running) tasks targeting Claude, to guard runtime switches. */
export function openClaudeTasks() {
  try {
    return hub().listTasks({ to: 'claude', status: 'open', limit: 50 });
  } catch {
    return [];
  }
}

/** Validate and save a new Claude Code runtime selection in state.json (user-level only). */
export function updateClaudeRuntime(state, {
  runtime,
  cageAccount,
  cageProfile,
  allowAntigravityClaude,
  force = false,
} = {}) {
  if (state._corrupt && !force) {
    throw new Error(`${state._corrupt}\nFix or back up the state file, or re-run with --force to reset the Claude runtime setting.`);
  }
  if (runtime !== undefined && runtime !== null && !CLAUDE_RUNTIMES.includes(runtime)) {
    throw new Error(`Invalid Claude runtime "${runtime}". Choose one of: native, cage, off.`);
  }
  const current = state.claudeCode?.runtime || null;
  const nextRuntime = runtime !== undefined ? runtime : current;

  if (nextRuntime === 'cage' && allowAntigravityClaude === true) {
    throw new Error('Conflict: Antigravity Claude models cannot be enabled while Claude Code runtime is set to "cage".');
  }
  if (nextRuntime === 'off' && allowAntigravityClaude === true) {
    throw new Error('Conflict: Antigravity Claude models cannot be enabled while Claude Code runtime is set to "off".');
  }

  const switching = Boolean(nextRuntime && current && nextRuntime !== current);
  const open = switching ? openClaudeTasks() : [];
  if (open.length && !force) {
    const ids = open.map((t) => `${t.id} (${t.status})`).join(', ');
    throw new Error(`Cannot switch Claude runtime from "${current}" to "${nextRuntime}" while ${open.length} Claude task(s) are still open: ${ids}. Wait for or cancel them first (in-flight tasks cannot be moved across runtimes), or pass --force to switch for new tasks only.`);
  }

  state.claudeCode ||= { runtime: null, allowAntigravityClaude: null, cage: { account: null, profile: null, pluginInstalled: false, verifiedAt: null }, chosenAt: null, source: null };
  state.claudeCode.cage ||= { account: null, profile: null, pluginInstalled: false, verifiedAt: null };

  if (runtime !== undefined) {
    state.claudeCode.runtime = runtime;
    state.claudeCode.chosenAt = new Date().toISOString();
    state.claudeCode.source = 'explicit';
  }
  if (nextRuntime === 'cage' || nextRuntime === 'off') {
    state.claudeCode.allowAntigravityClaude = false;
  } else if (allowAntigravityClaude !== undefined) {
    state.claudeCode.allowAntigravityClaude = allowAntigravityClaude;
  }
  if (cageAccount !== undefined) {
    state.claudeCode.cage.account = cageAccount ? String(cageAccount).trim() : null;
  }
  if (cageProfile !== undefined) {
    state.claudeCode.cage.profile = cageProfile ? path.resolve(String(cageProfile)) : null;
  }
  if (nextRuntime === 'off') {
    state.bridge.claude = false;
  }
  delete state._corrupt;
  return { state, previous: current, next: nextRuntime, openTasks: open };
}

/** Save updated state helper. */
export function persistClaudeRuntime(opts) {
  const state = loadState();
  const res = updateClaudeRuntime(state, opts);
  saveState(res.state);
  return res;
}

/** Build the interactive / error runtime choice prompt text. */
export function formatRuntimeChoicePrompt({ hasNative = nativeClaudeExists(), hasCage = cageExists() } = {}) {
  return [
    'Where should Claude Code run? (你想在哪里运行 Claude Code？)',
    `  1. native — Native Claude Code on this computer (${hasNative ? 'detected' : 'not detected'}; does not require Cage)`,
    `  2. cage   — Isolated Claude Cage environment (${hasCage ? 'detected' : 'not detected'}; only accesses authorized shared projects; pauses if Cage is unavailable)`,
    '  3. off    — Do not enable Claude for now (other agents continue working independently)',
    '',
    'Choose explicitly:',
    '  node bin/duet.js claude-runtime native --yes',
    '  node bin/duet.js claude-runtime cage --yes',
    '  node bin/duet.js claude-runtime off --yes',
    'Or with install:',
    '  node bin/duet.js install --agents codex,antigravity,claude --claude-runtime native|cage',
    '  node bin/duet.js install --agents codex,antigravity --claude-runtime off',
  ].join('\n');
}
