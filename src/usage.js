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

const win = (w) => (w && Number.isFinite(Number(w.usedPercent)) ? { usedPercent: Number(w.usedPercent), windowMins: num(w.windowDurationMins), resetsAt: w.resetsAt ? num(w.resetsAt) * 1000 : null } : null);

/** The windows (5-hour, weekly …) in one account/rateLimits/updated report; [] if it has none. */
export const windowsOf = (rateLimits) => [win(rateLimits?.primary), win(rateLimits?.secondary)].filter(Boolean);

function loadQuota() {
  const q = hub().getPref('quota.codex');
  if (!q) return { limits: {}, plan: null, blocked: null };
  // Before 0.5.1 only one limit was kept.
  if (!q.limits && q.windows) return { limits: q.windows.length ? { codex: { windows: q.windows, seenAt: q.seenAt } } : {}, plan: q.plan, blocked: null };
  return { limits: q.limits || {}, plan: q.plan || null, blocked: q.blocked || null };
}

/**
 * Keep what Codex last said about each of the account's limits. Codex reports several (the
 * "codex" limit, and e.g. "premium" for the most capable models), some without any windows;
 * an empty report must not wipe what is known.
 */
export function saveCodexQuota(rateLimits) {
  const windows = windowsOf(rateLimits);
  if (!windows.length) return;
  const q = loadQuota();
  q.limits[rateLimits.limitId || 'codex'] = { windows, seenAt: Date.now() };
  hub().setPref('quota.codex', { ...q, plan: rateLimits.planType || q.plan, seenAt: Date.now() });
}

/** "… try again at 3:29 PM." → that time (today, or tomorrow if it has passed), in ms. */
export function parseTryAgain(message, now = Date.now()) {
  const m = /try again at\s+(\d{1,2}):(\d{2})\s*([AaPp][Mm])?/.exec(message || '');
  if (!m) return null;
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (/p/i.test(m[3]) ? 12 : 0);
  const d = new Date(now);
  d.setHours(h, Number(m[2]), 0, 0);
  if (d.getTime() < now - 60000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

/** Codex said the usage limit is reached ("try again at …"): no handing work to Codex until then. */
export function saveCodexBlocked(message, now = Date.now()) {
  const until = parseTryAgain(message, now);
  if (!until) return null;
  const q = loadQuota();
  hub().setPref('quota.codex', { ...q, blocked: { until, message: String(message).slice(0, 300), at: now }, seenAt: now });
  return until;
}

export const windowName = (mins) => (mins === 300 ? '5-hour' : mins === 10080 ? 'weekly' : mins ? `${Math.round(mins / 60)}-hour` : 'usage');
const limitLabel = (id, mins, key) => `${id && !['codex', 'claude'].includes(id) ? `${id} ` : ''}${mins ? windowName(mins) : String(key || 'usage').replace(/_/g, ' ')} limit`;
export function when(ms) {
  const d = new Date(ms);
  const pad = (n) => String(n).padStart(2, '0');
  const sameDay = d.toDateString() === new Date().toDateString();
  return `${sameDay ? '' : `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} `}${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** Codex's limits as last reported (windows that have reset since show usedPercent null). Null if never reported. */
export function codexQuota(now = Date.now()) {
  const q = loadQuota();
  const limits = Object.entries(q.limits).map(([id, l]) => ({
    id,
    seenAt: l.seenAt,
    windows: l.windows.map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, usedPercent: null } : w)),
  }));
  const blocked = q.blocked?.until > now ? q.blocked : null;
  if (!limits.length && !blocked) return null;
  return { limits, blocked, plan: q.plan, seenAt: Math.max(0, ...limits.map((l) => l.seenAt || 0)) };
}

export function describeCodexQuota(q = codexQuota()) {
  if (!q) return null;
  const parts = [];
  if (q.blocked) parts.push(`usage limit reached: Codex says try again at ${when(q.blocked.until)}`);
  for (const l of q.limits) {
    for (const w of l.windows) {
      parts.push(w.usedPercent === null
        ? `${limitLabel(l.id, w.windowMins)} has reset since`
        : `${limitLabel(l.id, w.windowMins)} ${w.usedPercent}% used${w.resetsAt ? ` (resets ${when(w.resetsAt)})` : ''}`);
    }
  }
  return parts.length ? `${parts.join(', ')}${q.seenAt ? `; as of ${when(q.seenAt)}` : ''}` : null;
}

/** Why handing work to Codex should stop now, if it should: {name, usedPercent, resetsAt, untilMs}. */
export function codexQuotaStop(now = Date.now()) {
  const q = codexQuota(now);
  if (!q) return null;
  if (q.blocked) return { name: 'usage', usedPercent: 100, resetsAt: when(q.blocked.until), untilMs: q.blocked.until, reached: true };
  for (const l of q.limits) {
    const w = l.windows.find((x) => x.usedPercent !== null && x.usedPercent >= quotaStopPct());
    if (w) return { name: limitLabel(l.id, w.windowMins).replace(/ limit$/, ''), usedPercent: w.usedPercent, resetsAt: w.resetsAt ? when(w.resetsAt) : null, untilMs: w.resetsAt };
  }
  return null;
}

/** Tracks how a task moved Codex's limits: start and latest usedPercent per limit window. */
export function limitTracker() {
  const seen = new Map();
  const addWindows = (id, windows) => {
    for (const w of windows) {
      const key = `${id}|${w.windowMins || w.key}`;
      const prev = seen.get(key);
      seen.set(key, { id, windowMins: w.windowMins, key: w.key, from: prev ? prev.from : w.usedPercent, to: w.usedPercent, resetsAt: w.resetsAt });
    }
    return windows;
  };
  return {
    add: (rateLimits) => addWindows(rateLimits.limitId || 'codex', windowsOf(rateLimits)),
    addWindows,
    used: () => [...seen.values()].map((v) => ({ name: limitLabel(v.id, v.windowMins, v.key), from: v.from, to: v.to })),
  };
}

export const describeLimitUse = (used) => (used?.length
  ? used.map((u) => `${u.name} ${u.from}% → ${u.to}%${u.to > u.from ? ` (+${u.to - u.from})` : ''}`).join(', ')
  : null);

// ---- Claude Code ---------------------------------------------------------------------------

/** Claude Code's usage ({input_tokens, cache_creation_input_tokens, cache_read_input_tokens, output_tokens}). */
export const fromClaude = (u) => u && ({
  input: num(u.input_tokens) + num(u.cache_creation_input_tokens) + num(u.cache_read_input_tokens),
  cached: num(u.cache_read_input_tokens),
  output: num(u.output_tokens),
});

/**
 * When Claude says its usage limit is reached: the reset time, if the message gives one
 * ("…limit reached|1765400000", "resets 3pm", "resets at 3:30 PM"). Null if it does not.
 */
export function parseClaudeReset(message, now = Date.now()) {
  const text = String(message || '');
  const epoch = /\|(\d{10})\b/.exec(text);
  if (epoch) return Number(epoch[1]) * 1000;
  const m = /resets?(?: at)?\s+(\d{1,2})(?::(\d{2}))?\s*([ap]m)/i.exec(text);
  if (!m) return null;
  const d = new Date(now);
  d.setHours((Number(m[1]) % 12) + (/p/i.test(m[3]) ? 12 : 0), Number(m[2] || 0), 0, 0);
  if (d.getTime() < now - 60000) d.setDate(d.getDate() + 1);
  return d.getTime();
}

export const isLimitMessage = (message) => /usage limit|limit reached|rate limit|hit your limit|out of (extra )?usage/i.test(String(message || ''));

export function claudeQuotaPrefKey(scope = null) {
  if (!scope || scope === 'native' || scope === 'claude-code') return 'quota.claude';
  const parts = String(scope).replace(/^cage:/, '').split(':')
    .map((p) => p.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, ''))
    .filter(Boolean);
  return `quota.claude.cage.${parts.length ? parts.join('.') : 'default'}`;
}

function loadClaudeQuota(scope = null) { return hub().getPref(claudeQuotaPrefKey(scope)) || {}; }

/**
 * Keep what Claude Code reported about the plan's limits (its rate_limit_event):
 * unifiedWindows {five_hour: {utilization 0..1, resetsAt}, seven_day: {…}}. Returns the windows.
 * Scoped by runtime/binding (`native` -> `quota.claude`, `cage:<key>` -> `quota.claude.cage.<key>`).
 */
export function saveClaudeQuota(info, now = Date.now(), scope = null) {
  const windows = Object.entries(info?.unifiedWindows || {})
    .filter(([, w]) => w && Number.isFinite(Number(w.utilization)))
    .map(([key, w]) => ({ key, usedPercent: Math.round(Number(w.utilization) * 100), windowMins: key === 'five_hour' ? 300 : key === 'seven_day' ? 10080 : null, resetsAt: w.resetsAt ? num(w.resetsAt) * 1000 : null }));
  const key = claudeQuotaPrefKey(scope);
  const q = loadClaudeQuota(scope);
  const rejected = info?.status === 'rejected' && info.resetsAt ? { until: num(info.resetsAt) * 1000, message: `Claude's ${String(info.rateLimitType || 'usage').replace(/_/g, ' ')} limit is reached`, at: now } : null;
  if (!windows.length && !rejected) return [];
  hub().setPref(key, { windows: windows.length ? windows : q.windows || [], blocked: rejected || q.blocked || null, seenAt: now });
  return windows;
}

export function saveClaudeBlocked(message, now = Date.now(), scope = null) {
  const until = parseClaudeReset(message, now);
  if (!until) return null;
  const key = claudeQuotaPrefKey(scope);
  hub().setPref(key, { ...loadClaudeQuota(scope), blocked: { until, message: String(message).slice(0, 300), at: now } });
  return until;
}

export function claudeQuota(now = Date.now(), scope = null) {
  const q = loadClaudeQuota(scope);
  const windows = (q.windows || []).map((w) => (w.resetsAt && w.resetsAt <= now ? { ...w, usedPercent: null } : w));
  const blocked = q.blocked?.until > now ? q.blocked : null;
  if (!windows.length && !blocked) return null;
  return { windows, blocked, seenAt: q.seenAt };
}

export function describeClaudeQuota(q = null, scope = null) {
  const resolved = q === null ? claudeQuota(Date.now(), scope) : q;
  if (!resolved) return null;
  const parts = [];
  if (resolved.blocked) parts.push(`usage limit reached until ${when(resolved.blocked.until)}`);
  for (const w of resolved.windows) {
    parts.push(w.usedPercent === null ? `${limitLabel('claude', w.windowMins, w.key)} has reset since` : `${limitLabel('claude', w.windowMins, w.key)} ${w.usedPercent}% used${w.resetsAt ? ` (resets ${when(w.resetsAt)})` : ''}`);
  }
  return parts.length ? `${parts.join(', ')}${resolved.seenAt ? `; as of ${when(resolved.seenAt)}` : ''}` : null;
}

export function claudeQuotaStop(now = Date.now(), scope = null) {
  const q = claudeQuota(now, scope);
  if (!q) return null;
  if (q.blocked) return { name: 'usage', reached: true, usedPercent: 100, resetsAt: when(q.blocked.until), untilMs: q.blocked.until };
  const w = q.windows.find((x) => x.usedPercent !== null && x.usedPercent >= quotaStopPct());
  return w ? { name: limitLabel('claude', w.windowMins, w.key).replace(/ limit$/, ''), usedPercent: w.usedPercent, resetsAt: w.resetsAt ? when(w.resetsAt) : null, untilMs: w.resetsAt } : null;
}
