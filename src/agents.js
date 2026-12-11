// Which agents duet knows, what they are called, and which ones are set up on this machine.
// Any two of them, or all three, can work together.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { loadState } from './state.js';
import { which } from './paths.js';

export const AGENTS = ['codex', 'antigravity', 'claude'];
export const PRETTY = { codex: 'Codex', antigravity: 'Antigravity', claude: 'Claude', user: 'the user' };
export const SESSION_WORD = { codex: 'Codex thread', antigravity: 'Antigravity conversation', claude: 'Claude Code session' };

/** The Claude Code CLI. */
export function claudeBin() {
  return process.env.DUET_CLAUDE_BIN || which('claude') || path.join(process.env.HOME || os.homedir(), '.local', 'bin', 'claude');
}
export const claudeInstalled = () => fs.existsSync(claudeBin());

/** Agents duet is installed for. Before 0.7 there was no choice: Codex and Antigravity. */
export function installedAgents(state = loadState()) {
  const on = AGENTS.filter((a) => state.bridge?.[a]);
  return on.length ? on : ['codex', 'antigravity'];
}

/**
 * The agents `me` can hand work to. "Claude" can also run as a Claude model inside
 * Antigravity, so Codex can ask Claude whenever Antigravity is set up, even without Claude Code.
 */
export function peersOf(me, installed = installedAgents()) {
  const peers = installed.filter((a) => a !== me);
  if (me === 'codex' && !peers.includes('claude') && installed.includes('antigravity')) peers.push('claude');
  return peers;
}
