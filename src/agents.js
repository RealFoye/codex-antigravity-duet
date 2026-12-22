// Which agents duet knows, what they are called, and which ones are set up on this machine.
// Any two of them, or all three, can work together.
import { loadState } from './state.js';
import {
  resolveClaudePolicy,
  antigravityClaudeAllowed,
  nativeClaudeBin,
  nativeClaudeExists,
  cageBinPath,
  cageExists,
} from './claude-policy.js';

export const AGENTS = ['codex', 'antigravity', 'claude'];
export const PRETTY = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude', user: 'the user' };
export const SESSION_WORD = { codex: 'Codex thread', antigravity: 'Antigravity conversation', claude: 'Claude Code session' };

/**
 * The native Claude Code CLI path.
 * Only returns a path when `effectiveRuntime === 'native'` is confirmed; returns null
 * in `cage`, `off`, corrupted, or unconfirmed states so native `claude` is never probed or run.
 */
export function claudeBin(state = loadState()) {
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt || policy.ambiguous || policy.effectiveRuntime !== 'native') return null;
  return nativeClaudeBin();
}

/**
 * Whether native Claude Code CLI is installed AND explicitly allowed by current policy.
 * Never checks or touches native Claude when runtime is `cage`, `off`, corrupted, or unconfirmed.
 */
export function claudeInstalled(state = loadState()) {
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt || policy.ambiguous || policy.effectiveRuntime !== 'native') return false;
  return nativeClaudeExists();
}

/**
 * Whether Cage CLI is installed AND allowed by current policy.
 * Never checks or touches Cage when runtime is `native`, `off`, corrupted, or unconfirmed.
 */
export function cageAvailableForPolicy(state = loadState()) {
  const policy = resolveClaudePolicy(state);
  if (policy.corrupt || policy.ambiguous || policy.effectiveRuntime !== 'cage') return false;
  return cageExists();
}

export { nativeClaudeBin, nativeClaudeExists, cageBinPath, cageExists };

/** Agents duet is installed for. Before 0.7 there was no choice: Codex and Antigravity. */
export function installedAgents(state = loadState()) {
  const policy = resolveClaudePolicy(state);
  const on = AGENTS.filter((a) => {
    if (!state.bridge?.[a]) return false;
    if (a === 'claude' && (policy.corrupt || policy.effectiveRuntime === 'off')) return false;
    return true;
  });
  return on.length ? on : ['codex', 'antigravity'];
}

/**
 * The agents `me` can hand work to.
 * "Claude" can also run as a Claude model inside Antigravity (an independent provider on
 * Antigravity's quota) ONLY when allowed by the user's Claude policy.
 * When Claude is explicitly turned off (`off`) or configured for Cage-only (`cage`),
 * Antigravity is never silently added as a Claude route.
 */
export function peersOf(me, installed = null, state = loadState()) {
  const list = installed || installedAgents(state);
  const policy = resolveClaudePolicy(state);
  const peers = list.filter((a) => {
    if (a === me) return false;
    if (a === 'claude' && (policy.corrupt || policy.effectiveRuntime === 'off')) return false;
    return true;
  });
  if (me === 'codex' && !peers.includes('claude') && list.includes('antigravity') && antigravityClaudeAllowed(state)) {
    peers.push('claude');
  }
  return peers;
}
