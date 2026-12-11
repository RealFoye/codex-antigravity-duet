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
const limitLabel = (id, mins) => `${id && id !== 'codex' ? `${id} ` : ''}${windowName(mins)} limit`;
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
  return {
    add(rateLimits) {
      for (const w of windowsOf(rateLimits)) {
        const key = `${rateLimits.limitId || 'codex'}|${w.windowMins}`;
        const prev = seen.get(key);
        seen.set(key, { id: rateLimits.limitId || 'codex', windowMins: w.windowMins, from: prev ? prev.from : w.usedPercent, to: w.usedPercent, resetsAt: w.resetsAt });
      }
      return windowsOf(rateLimits);
    },
    used: () => [...seen.values()].map((v) => ({ name: limitLabel(v.id, v.windowMins), from: v.from, to: v.to })),
  };
}

export const describeLimitUse = (used) => (used?.length
  ? used.map((u) => `${u.name} ${u.from}% → ${u.to}%${u.to > u.from ? ` (+${u.to - u.from})` : ''}`).join(', ')
  : null);
