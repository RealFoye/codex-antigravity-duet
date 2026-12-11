// Token usage and quota, as Codex and Antigravity report them (nothing is estimated).
// Usage is kept as {input, cached, output}: `input` counts every input token, cached ones
// included; `cached` is the part of input served from the cache (cheaper, and it counts less
// toward limits); `output` includes reasoning.
import { hub } from './hub.js';

const num = (v) => Number(v) || 0;

/** Codex app-server ({inputTokens, cachedInputTokens, outputTokens}) or codex exec (snake_case). */
export const fromCodex = (u) => u && ({
  input: num(u.inputTokens ?? u.input_tokens),
  cached: num(u.cachedInputTokens ?? u.cached_input_tokens),
  output: num(u.outputTokens ?? u.output_tokens),
});

/** The Antigravity app (modelUsage) and the agy CLI (usage): input there excludes cache reads. */
export const fromAntigravity = (u) => u && ({
  input: num(u.inputTokens ?? u.input_tokens) + num(u.cacheReadTokens ?? u.cache_read_tokens),
  cached: num(u.cacheReadTokens ?? u.cache_read_tokens),
  output: num(u.outputTokens ?? u.output_tokens),
});

export const addUsage = (a, b) => (!a ? b : !b ? a : { input: a.input + b.input, cached: a.cached + b.cached, output: a.output + b.output });

/** Usage of one Codex turn, from the first and the latest thread/tokenUsage/updated (thread totals). */
export function codexTurnUsage(first, latest) {
  if (!first || !latest) return null;
  const before = { input: num(first.total?.inputTokens) - num(first.last?.inputTokens), cached: num(first.total?.cachedInputTokens) - num(first.last?.cachedInputTokens), output: num(first.total?.outputTokens) - num(first.last?.outputTokens) };
  const after = fromCodex(latest.total || {});
  return { input: after.input - before.input, cached: after.cached - before.cached, output: after.output - before.output };
}

/** Stored usage, including the raw agy CLI form older tasks kept. */
export const normalizeUsage = (u) => (!u ? null : 'input' in u ? u : fromAntigravity(u));

const fmt = (n) => Math.round(n).toLocaleString('en-US');
export function formatUsage(u) {
  u = normalizeUsage(u);
  if (!u) return null;
  return `${fmt(u.input + u.output)} (in ${fmt(u.input)}, of which cached ${fmt(u.cached)}; out ${fmt(u.output)})`;
}

// ---- Codex quota (account rate limits) -------------------------------------------------

export const QUOTA_STOP_PCT_DEFAULT = 90;
export function quotaStopPct() {
  const v = Number(process.env.DUET_QUOTA_STOP_PCT);
  return Number.isFinite(v) && v > 0 && v <= 100 ? v : QUOTA_STOP_PCT_DEFAULT;
}

/** Keep what Codex last said about the account's limits (from account/rateLimits/updated). */
export function saveCodexQuota(rateLimits) {
  if (!rateLimits) return;
  const win = (w) => (w && Number.isFinite(Number(w.usedPercent)) ? { usedPercent: Number(w.usedPercent), windowMins: num(w.windowDurationMins), resetsAt: w.resetsAt ? num(w.resetsAt) * 1000 : null } : null);
  hub().setPref('quota.codex', { windows: [win(rateLimits.primary), win(rateLimits.secondary)].filter(Boolean), plan: rateLimits.planType || null, seenAt: Date.now() });
}

const windowName = (mins) => (mins === 300 ? '5-hour' : mins === 10080 ? 'weekly' : mins ? `${Math.round(mins / 60)}-hour` : 'usage');
function when(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const sameDay = d.toDateString() === new Date().toDateString();
  return `${sameDay ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Codex's limits as last reported, without windows that have reset since. Null if never reported. */
export function codexQuota(now = Date.now()) {
  const q = hub().getPref('quota.codex');
  if (!q) return null;
  const windows = q.windows.map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, usedPercent: null } : w));
  return { ...q, windows };
}

export function describeCodexQuota(q = codexQuota()) {
  if (!q) return null;
  const parts = q.windows.map((w) => (w.usedPercent === null
    ? `${windowName(w.windowMins)} limit has reset since`
    : `${windowName(w.windowMins)} limit ${w.usedPercent}% used${w.resetsAt ? ` (resets ${when(w.resetsAt)})` : ''}`));
  return parts.length ? `${parts.join(', ')}; as of ${when(q.seenAt)}` : null;
}

/** The first Codex limit that is used up to the stop threshold, if any. */
export function codexQuotaStop(now = Date.now()) {
  const q = codexQuota(now);
  const w = q?.windows.find((x) => x.usedPercent !== null && x.usedPercent >= quotaStopPct());
  return w ? { name: windowName(w.windowMins), usedPercent: w.usedPercent, resetsAt: w.resetsAt ? when(w.resetsAt) : null } : null;
}
