// Which models and thinking levels each side offers, and which one the user picked.
// The choice is stored in the hub, so both MCP servers and the CLI see the same one.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { paths, ensureDir, codexBin } from './paths.js';
import { hub } from './hub.js';
import { readCodexConfig } from './codex-config.js';
import { agyBin } from './agy.js';
import { slugOfLabel } from './ag-app.js';
import { PRETTY as pretty, claudeInstalled, installedAgents } from './agents.js';
import {
  resolveClaudePolicy,
  antigravityClaudeAllowed,
  isClaudeModelName,
  assertAntigravityModelAllowed,
} from './claude-policy.js';

const TTL_MS = 6 * 3600 * 1000;
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];

let lastListError = null;

/**
 * A model list, refreshed every few hours. Reading it can fail now and then (a CLI being
 * updated, a slow first start), so try twice, and if both fail use the last list that was
 * read rather than none.
 */
function cached(name, key, fetch) {
  const file = path.join(paths.duetHome, name);
  let c = null;
  try { c = JSON.parse(fs.readFileSync(file, 'utf8')); } catch { /* no cache yet */ }
  const usable = c && Array.isArray(c.models) && c.models.length && typeof c.models[0] === 'object';
  if (usable && c.key === key && Date.now() - c.at < TTL_MS) return c.models;
  const models = fetch() || fetch();
  if (models?.length) {
    ensureDir(paths.duetHome);
    fs.writeFileSync(file, JSON.stringify({ key, at: Date.now(), models }));
    lastListError = null;
    return models;
  }
  return usable ? c.models : null;
}

/** Model names are matched loosely: "6.2astra", "GPT-6.2-Astra" and "gpt-6.2-astra" are the same. */
const looseKey = (s) => String(s).toLowerCase().replace(/[^a-z0-9]/g, '').replace(/^gpt/, '');

/** The slug for a model the user named in any spelling; unchanged if it matches nothing (or several). */
export function resolveModel(agent, name) {
  if (!name || name === 'default') return name;
  const models = modelsFor(agent);
  if (!models?.length || models.some((m) => m.slug === name)) return name;
  const k = looseKey(name);
  const hits = models.filter((m) => looseKey(m.slug) === k || looseKey(m.name) === k);
  return hits.length === 1 ? hits[0].slug : name;
}

/** Codex models this CLI version may use: [{slug, name, description, efforts, defaultEffort}]. Null if unknown. */
export function codexModels(bin = codexBin()) {
  return cached('codex-models.json', bin, () => {
    try {
      const out = execFileSync(bin, ['debug', 'models'], { encoding: 'utf8', timeout: 45000, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 32 * 1024 * 1024 });
      const d = JSON.parse(out);
      return (Array.isArray(d) ? d : d.models || [])
        .filter((m) => m.visibility === 'list' && m.slug)
        .map((m) => ({
          slug: m.slug,
          name: m.display_name || m.slug,
          description: m.description || '',
          efforts: (m.supported_reasoning_levels || []).map((l) => (typeof l === 'string' ? l : l.effort)).filter(Boolean),
          defaultEffort: m.default_reasoning_level || null,
        }));
    } catch (e) {
      lastListError = `${bin} debug models: ${(e.stderr || e.message || '').toString().trim().split('\n').pop().slice(0, 200)}`;
      return null;
    }
  });
}

/** Slugs only, for quick membership checks. */
export const codexCatalog = (bin) => codexModels(bin)?.map((m) => m.slug) || null;

/** Raw Antigravity models before policy filtering. */
function rawAgyModels() {
  const bin = agyBin();
  if (fs.existsSync(bin)) {
    const models = cached('agy-models.json', bin, () => {
      try {
        const out = execFileSync(bin, ['models'], { encoding: 'utf8', timeout: 60000, stdio: ['ignore', 'pipe', 'ignore'] });
        return out.split('\n').map((l) => l.split('\t')).filter((p) => p.length >= 2 && p[0].trim())
          .map(([slug, name]) => ({ slug: slug.trim(), name: name.trim(), description: '', efforts: [], defaultEffort: null }));
      } catch { return null; }
    });
    if (models?.length) return models;
  }
  try {
    const c = JSON.parse(fs.readFileSync(path.join(paths.duetHome, 'ag-app-models.json'), 'utf8'));
    return c.models.map((m) => ({ slug: slugOfLabel(m.label), name: m.label, description: '', efforts: [], defaultEffort: null }));
  } catch { return null; }
}

/**
 * Antigravity models from `agy models` (or the app's cached list).
 * When Antigravity Claude models are disallowed by policy (e.g. Cage mode or off),
 * Claude models are filtered out so Antigravity only offers non-Claude models.
 */
export function agyModels({ includeDisallowed = false } = {}) {
  const list = rawAgyModels();
  if (!list) return null;
  if (includeDisallowed || antigravityClaudeAllowed()) return list;
  return list.filter((m) => !isClaudeModelName(m.slug) && !isClaudeModelName(m.name));
}

// Claude Code takes an alias for the latest model of each kind (or a full model name).
export const CLAUDE_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
export const CLAUDE_CODE_MODELS = [
  { slug: 'fable', name: 'Claude Fable 5.2', description: 'The most capable; uses the plan fastest.' },
  { slug: 'opus', name: 'Claude Opus 5.5', description: 'Strong reasoning and coding.' },
  { slug: 'sonnet', name: 'Claude Sonnet 5.5', description: 'Balanced: good for most handed-over work.' },
  { slug: 'haiku', name: 'Claude Haiku 5.5', description: 'Fast and light, for simple tasks.' },
].map((m) => ({ ...m, efforts: CLAUDE_EFFORTS, defaultEffort: null }));

/** Claude models offered inside Antigravity (independent provider; empty when disallowed). */
export const agClaudeModels = () => (antigravityClaudeAllowed() ? (rawAgyModels() || []).filter((m) => isClaudeModelName(`${m.slug} ${m.name}`)) : []);

export const modelsFor = (agent) => (agent === 'codex' ? codexModels() : agent === 'claude' ? [...CLAUDE_CODE_MODELS, ...agClaudeModels()] : agyModels());

/**
 * Where "Claude" can run for `me`, governed by the user's Claude runtime policy:
 * - runtime = 'cage': strictly Cage Claude Code (`chosen: 'cage'`), never native, never Antigravity.
 * - runtime = 'off': disabled (`chosen: null`), never native, never Cage, never Antigravity.
 * - runtime = 'native' (or unconfigured native-only): native Claude Code and optionally
 *   Antigravity as an independent provider (only from Codex, when allowed).
 */
export function claudeRoutes(me, overrides = {}) {
  const policy = resolveClaudePolicy();
  if (policy.corrupt) {
    return { runtime: 'off', code: false, cage: false, ag: false, chosen: null, error: policy.corrupt, needsChoice: false };
  }
  if (policy.effectiveRuntime === 'off') {
    return { runtime: 'off', code: false, cage: false, ag: false, chosen: null, error: null, needsChoice: false };
  }
  if (policy.effectiveRuntime === 'cage') {
    return { runtime: 'cage', code: false, cage: true, ag: false, chosen: 'cage', error: null, needsChoice: false };
  }
  if (policy.ambiguous) {
    return { runtime: null, code: false, cage: false, ag: false, chosen: null, error: policy.ambiguousReason, needsChoice: true };
  }

  const code = overrides.code !== undefined ? overrides.code : claudeInstalled();
  const agAllowed = antigravityClaudeAllowed();
  const ag = overrides.ag !== undefined
    ? (overrides.ag && agAllowed)
    : (me === 'codex' && agAllowed && installedAgents().includes('antigravity'));
  const via = getChoice('claude')?.via;
  let chosen = null;
  if (!code && ag) chosen = 'antigravity';
  else if (code && !ag) chosen = 'claude-code';
  else if (code && ag) chosen = via === 'antigravity' ? 'antigravity' : 'claude-code';
  return { runtime: 'native', code, cage: false, ag, chosen, error: null, needsChoice: false };
}

// ---- the user's choice ----------------------------------------------------------

/** {model, effort} (null = the tool's own default), or null if the user never chose. */
export function getChoice(agent) {
  return hub().getPref(`model.${agent}`);
}

/**
 * Save the user's choice. `fallback` (optional) is a model to switch to when the chosen one's
 * quota is used up (Antigravity reports quota per model); "" or "none" removes it, omitted keeps it.
 */
export function setChoice(agent, { model, effort, fallback, via, me }) {
  const norm = (v) => (v && v !== 'default' ? v : null);
  const policy = resolveClaudePolicy();

  if (agent === 'antigravity') {
    const resolvedModel = norm(resolveModel('antigravity', model));
    if (resolvedModel) assertAntigravityModelAllowed(resolvedModel);
    if (model && model !== 'default') assertAntigravityModelAllowed(model);
  }

  const choice = { model: norm(resolveModel(agent, model)), effort: norm(effort) };

  if (agent === 'claude') {
    if (policy.corrupt) throw new Error(`Cannot configure Claude model while duet configuration is corrupted: ${policy.corrupt}`);
    if (policy.effectiveRuntime === 'off') throw new Error('Claude is disabled (claudeCode.runtime = off). Enable it with `node bin/duet.js claude-runtime native|cage` first.');
    if (policy.ambiguous) throw new Error(policy.ambiguousReason);

    const routes = claudeRoutes(me || 'codex');
    const normVia = via === 'native' ? 'claude-code' : via;

    if (routes.runtime === 'cage') {
      if (normVia === 'antigravity') throw new Error('Antigravity Claude models are disabled because Claude Code runtime is set to "cage".');
      if (normVia === 'claude-code') throw new Error('Native Claude Code is disabled because Claude Code runtime is set to "cage".');
      // Reject picking an Antigravity-only Claude variant slug/name when in Cage mode.
      const rawAg = (rawAgyModels() || []).some((m) => m.slug === choice.model && !CLAUDE_CODE_MODELS.some((c) => c.slug === choice.model));
      if (rawAg) throw new Error(`"${choice.model}" is an Antigravity model, which cannot be used in Cage mode. Choose a Claude Code model: ${CLAUDE_CODE_MODELS.map((m) => m.slug).join(', ')}, or "default".`);
      choice.via = 'cage';
    } else {
      if (normVia === 'cage') throw new Error('Cage runtime is not selected. Switch first with `node bin/duet.js claude-runtime cage`.');
      const inAg = agClaudeModels().some((m) => m.slug === choice.model);
      choice.via = normVia || (inAg ? 'antigravity' : 'claude-code');
      if (choice.via === 'antigravity' && !routes.ag) {
        throw new Error(antigravityClaudeAllowed()
          ? 'Claude inside Antigravity can only be used from Codex, with Antigravity set up.'
          : 'Claude inside Antigravity is disabled by your current Claude settings.');
      }
      if (choice.via === 'claude-code' && !routes.code) {
        throw new Error(routes.ag
          ? 'Claude Code is not installed here; choose one of the Claude models in Antigravity instead.'
          : 'Native Claude Code is not installed here.');
      }
    }
  }

  validate(agent, choice);
  const prev = getChoice(agent);
  let fb = fallback === undefined ? prev?.fallback || null : (fallback && fallback !== 'none' ? resolveModel(agent, fallback) : null);
  if (agent === 'antigravity' && fb) assertAntigravityModelAllowed(fb);
  if (agent === 'antigravity' && fallback && fallback !== 'none') assertAntigravityModelAllowed(fallback);
  if (fb) validate(agent, { model: fb, via: choice.via });
  hub().setPref(`model.${agent}`, { ...choice, ...(fb ? { fallback: fb } : {}), chosen_at: new Date().toISOString() });
  return { ...choice, fallback: fb };
}

/** Throw a helpful error if this model/effort is not available on that side. */
export function validate(agent, { model, effort, via }) {
  if (agent === 'claude') {
    // Antigravity's Claude models are checked against Antigravity's list (only when allowed).
    if (via === 'antigravity') {
      if (!antigravityClaudeAllowed()) throw new Error('Claude models inside Antigravity are disabled by your current Claude settings.');
      return validate('antigravity', { model, effort });
    }
    if (model && !CLAUDE_CODE_MODELS.some((m) => m.slug === model) && !/^claude-/.test(model)) {
      throw new Error(`Claude Code model "${model}" is not known. Use ${CLAUDE_CODE_MODELS.map((m) => m.slug).join(', ')} or a full model name (claude-…).`);
    }
    if (effort && !CLAUDE_EFFORTS.includes(effort)) throw new Error(`Thinking level "${effort}" is not available. Choose one of: ${CLAUDE_EFFORTS.join(', ')}.`);
    return;
  }
  if (agent === 'antigravity' && model) assertAntigravityModelAllowed(model);
  const models = modelsFor(agent);
  const found = model && models?.find((m) => m.slug === model);
  if (model && models?.length && !found) {
    throw new Error(`${pretty[agent]} model "${model}" is not available${agent === 'codex' ? ' to this Codex CLI version' : ''}. Available: ${models.map((m) => m.slug).join(', ')}.`);
  }
  if (!effort) return;
  let allowed = AGY_EFFORTS;
  if (agent === 'codex') {
    const m = found || models?.find((x) => x.slug === readCodexConfig().data?.model);
    allowed = m?.efforts?.length ? m.efforts : null;
  }
  if (allowed && !allowed.includes(effort)) {
    throw new Error(`Thinking level "${effort}" is not available${model ? ` for ${model}` : ''}. Choose one of: ${allowed.join(', ')}.`);
  }
}

export function describeChoice(agent, choice = getChoice(agent)) {
  if (agent === 'claude') {
    const policy = resolveClaudePolicy();
    if (policy.effectiveRuntime === 'off') return 'disabled (claudeCode.runtime = off)';
    if (!choice) return 'not chosen yet';
    if (policy.effectiveRuntime === 'cage') {
      if (choice.via === 'antigravity') return 'not chosen for Cage yet (previous preference was Antigravity Claude, which is blocked in Cage mode)';
      return `${choice.model || 'default'}${choice.effort ? `, thinking ${choice.effort}` : ''} (in Cage Claude Code, isolated Linux environment)${choice.fallback ? `; fallback: ${choice.fallback}` : ''}`;
    }
    const where = choice.via === 'antigravity'
      ? 'in Antigravity, on its quota'
      : 'in Claude Code, on the Claude plan';
    return `${choice.model || 'default'}${choice.effort ? `, thinking ${choice.effort}` : ''} (${where})${choice.fallback ? `; fallback: ${choice.fallback}` : ''}`;
  }
  if (!choice) return 'not chosen yet';
  if (agent === 'codex' && !choice.model) {
    const cfg = readCodexConfig().data || {};
    return `default (${cfg.model || 'Codex default'}${choice.effort || cfg.model_reasoning_effort ? `, thinking ${choice.effort || cfg.model_reasoning_effort}` : ''})`;
  }
  if (agent === 'antigravity' && !antigravityClaudeAllowed()) {
    const modelPart = isClaudeModelName(choice.model)
      ? 'blocked (previous Claude model is disabled by policy; pick a non-Claude model)'
      : `${choice.model || 'default'}${choice.effort ? `, thinking ${choice.effort}` : ''}`;
    const fbPart = choice.fallback
      ? (isClaudeModelName(choice.fallback)
        ? '; previous fallback disabled by Claude policy'
        : `; fallback when its quota is used up: ${choice.fallback}`)
      : '';
    return `${modelPart}${fbPart}`;
  }
  return `${choice.model || 'default'}${choice.effort ? `, thinking ${choice.effort}` : ''}${choice.fallback ? `; fallback when its quota is used up: ${choice.fallback}` : ''}`;
}

/** Quota per Antigravity model, as the app last reported it (refreshed when a task or a model list asks the app). */
function agQuotaByLabel() {
  try {
    const c = JSON.parse(fs.readFileSync(path.join(paths.duetHome, 'ag-app-models.json'), 'utf8'));
    if (Date.now() - c.at < 15 * 60 * 1000) return Object.fromEntries(c.models.filter((m) => m.quota).map((m) => [m.label, m.quota]));
  } catch { /* not known */ }
  return {};
}
const hhmm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
const quotaLeft = (q) => (!q ? '' : q.remaining > 0 ? ` — ${Math.round(q.remaining * 100)}% quota left` : ` — quota used up${q.resetsAt ? `, resets ${hhmm(q.resetsAt)}` : ''}`);

/** The list an agent shows the user when they need to pick. */
export function formatOptions(agent, { me } = {}) {
  if (agent === 'claude') return formatClaudeOptions(me || 'codex');
  const models = modelsFor(agent);
  const lines = [`${pretty[agent]} models (current choice: ${describeChoice(agent)}):`];
  if (!models?.length) {
    lines.push(`  (could not read the model list${lastListError ? ` (${lastListError})` : ''}. Ask again in a minute; the user can also name a model, e.g. "gpt-6.2-sol", or choose "default")`);
  } else if (agent === 'codex') {
    for (const m of models) {
      lines.push(`  - ${m.slug} (${m.name})${m.description ? `: ${m.description}` : ''}`);
      if (m.efforts.length) lines.push(`      thinking levels: ${m.efforts.join(', ')}${m.defaultEffort ? ` (default ${m.defaultEffort})` : ''}`);
    }
  } else {
    const quota = agQuotaByLabel();
    for (const m of models) lines.push(`  - ${m.slug} (${m.name})${quotaLeft(quota[m.name])}`);
    lines.push(`  Thinking level: most models come in variants (…-low / -medium / -high / -xhigh); pick the variant.`);
    lines.push(`  An explicit level can also be set: ${AGY_EFFORTS.join(', ')}.`);
  }
  lines.push('  Or "default" to use the tool\'s own default.', '', ...COST_NOTE);
  return lines.join('\n');
}

const COST_NOTE = [
  'Tell the user when they choose: the most capable models and the highest thinking levels use the quota much faster',
  '(one big task at the top level can take a large part of a 5-hour limit). For routine work handed over, a fast',
  'model at low or medium is usually enough; keep the top ones for hard problems. Each task\'s result shows what it used.',
];

function formatClaudeOptions(me) {
  const { runtime, code, cage, ag, error } = claudeRoutes(me);
  if (error) return `Claude models unavailable: ${error}`;
  if (runtime === 'off') return 'Claude is currently disabled (claudeCode.runtime = off). Enable it with `node bin/duet.js claude-runtime native|cage`.';
  const lines = [`Claude models (current choice: ${describeChoice('claude')}):`];
  if (cage) {
    lines.push('  In Cage Claude Code (isolated Linux environment — uses your Cage Claude account):');
    for (const m of CLAUDE_CODE_MODELS) lines.push(`  - ${m.slug} (${m.name}): ${m.description}`);
    lines.push(`      thinking levels: ${CLAUDE_EFFORTS.join(', ')}`);
  }
  if (code) {
    lines.push('  In Claude Code — uses the user\'s Claude plan:');
    for (const m of CLAUDE_CODE_MODELS) lines.push(`  - ${m.slug} (${m.name}): ${m.description}`);
    lines.push(`      thinking levels: ${CLAUDE_EFFORTS.join(', ')}`);
  }
  if (ag) {
    const quota = agQuotaByLabel();
    const list = agClaudeModels();
    lines.push(`  In Antigravity — uses Antigravity's quota, not the Claude plan${list.length ? ':' : ' (no Claude models listed right now)'}`);
    lines.push('    (independent provider; separate from native/Cage Claude Code)');
    for (const m of list) lines.push(`  - ${m.slug} (${m.name})${quotaLeft(quota[m.name])}`);
  }
  if (code && ag) lines.push('  Ask the user which provider to use: their Claude plan (Claude Code) or Antigravity\'s quota (independent provider). The choice is remembered; set_claude_model changes it.');
  lines.push(`  Or "default" for ${cage ? 'Cage Claude Code\'s' : 'Claude Code\'s'} own default.`, '', ...COST_NOTE);
  return lines.join('\n');
}
