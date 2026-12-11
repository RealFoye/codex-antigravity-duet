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

const TTL_MS = 6 * 3600 * 1000;
export const AGY_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
const pretty = { codex: 'Codex', antigravity: 'Antigravity' };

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

/**
 * Antigravity models from `agy models` ("slug<TAB>Display name" lines). The display names
 * are the Antigravity app's model labels, which is how a pick maps onto the app.
 * Without agy, the app's own list (cached when a task last ran in the app). Null if unknown.
 */
export function agyModels() {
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

export const modelsFor = (agent) => (agent === 'codex' ? codexModels() : agyModels());

// ---- the user's choice ----------------------------------------------------------

/** {model, effort} (null = the tool's own default), or null if the user never chose. */
export function getChoice(agent) {
  return hub().getPref(`model.${agent}`);
}

/**
 * Save the user's choice. `fallback` (optional) is a model to switch to when the chosen one's
 * quota is used up (Antigravity reports quota per model); "" or "none" removes it, omitted keeps it.
 */
export function setChoice(agent, { model, effort, fallback }) {
  const norm = (v) => (v && v !== 'default' ? v : null);
  const choice = { model: norm(resolveModel(agent, model)), effort: norm(effort) };
  validate(agent, choice);
  const prev = getChoice(agent);
  let fb = fallback === undefined ? prev?.fallback || null : (fallback && fallback !== 'none' ? resolveModel(agent, fallback) : null);
  if (fb) validate(agent, { model: fb });
  hub().setPref(`model.${agent}`, { ...choice, ...(fb ? { fallback: fb } : {}), chosen_at: new Date().toISOString() });
  return { ...choice, fallback: fb };
}

/** Throw a helpful error if this model/effort is not available on that side. */
export function validate(agent, { model, effort }) {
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
  if (!choice) return 'not chosen yet';
  if (agent === 'codex' && !choice.model) {
    const cfg = readCodexConfig().data || {};
    return `default (${cfg.model || 'Codex default'}${choice.effort || cfg.model_reasoning_effort ? `, thinking ${choice.effort || cfg.model_reasoning_effort}` : ''})`;
  }
  return `${choice.model || 'default'}${choice.effort ? `, thinking ${choice.effort}` : ''}${choice.fallback ? `; fallback when its quota is used up: ${choice.fallback}` : ''}`;
}

/** The list an agent shows the user when they need to pick. */
export function formatOptions(agent) {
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
    // Quota per model, as the Antigravity app last reported it (refreshed when a task or this list asks the app).
    let quota = {};
    try {
      const c = JSON.parse(fs.readFileSync(path.join(paths.duetHome, 'ag-app-models.json'), 'utf8'));
      if (Date.now() - c.at < 15 * 60 * 1000) quota = Object.fromEntries(c.models.filter((m) => m.quota).map((m) => [m.label, m.quota]));
    } catch { /* not known */ }
    const hm = (ms) => { const d = new Date(ms); return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`; };
    const left = (q) => (!q ? '' : q.remaining > 0 ? ` — ${Math.round(q.remaining * 100)}% quota left` : ` — quota used up${q.resetsAt ? `, resets ${hm(q.resetsAt)}` : ''}`);
    for (const m of models) lines.push(`  - ${m.slug} (${m.name})${left(quota[m.name])}`);
    lines.push(`  Thinking level: most models come in variants (…-low / -medium / -high / -xhigh); pick the variant.`);
    lines.push(`  An explicit level can also be set: ${AGY_EFFORTS.join(', ')}.`);
  }
  lines.push('  Or "default" to use the tool\'s own default.');
  lines.push('');
  lines.push('Tell the user when they choose: the most capable models and the highest thinking levels use the quota much faster');
  lines.push('(one big task at the top level can take a large part of a 5-hour limit). For routine work handed over, a fast');
  lines.push('model at low or medium is usually enough; keep the top ones for hard problems. Each task\'s result shows what it used.');
  return lines.join('\n');
}
