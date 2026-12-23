// Read Codex's config.toml and maintain one duet-managed block inside it.
// We never re-serialize the user's file (that would drop comments and ordering):
// the managed block is plain text between two marker lines, and every write is
// validated by parsing the whole file before it replaces the original.
import fs from 'node:fs';
import path from 'node:path';
import { parse } from 'smol-toml';
import { paths, ensureDir, replacePath } from './paths.js';

const BEGIN = '# >>> duet managed block (edit with `duet install` / `duet sync`; remove with `duet uninstall`) >>>';
const END = '# <<< duet managed block <<<';

export function readCodexConfig(file = paths.codexConfig) {
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { ok: true, text: '', data: {}, exists: false };
    return { ok: false, error: e.message, text: '', data: {} };
  }
  try { return { ok: true, text, data: parse(text), exists: true }; } catch (e) {
    return { ok: false, error: `config.toml does not parse: ${e.message}`, text, data: {} };
  }
}

const bareKey = (k) => (/^[A-Za-z0-9_-]+$/.test(k) ? k : JSON.stringify(k));

function tomlValue(v) {
  if (Array.isArray(v)) return `[${v.map(tomlValue).join(', ')}]`;
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  throw new Error(`Unsupported TOML value: ${JSON.stringify(v)}`);
}

/** Render `{name: serverConfig}` as [mcp_servers.<name>] tables (one level of sub-tables, e.g. env). */
export function renderServers(servers) {
  const out = [];
  for (const [name, cfg] of Object.entries(servers)) {
    const head = `mcp_servers.${bareKey(name)}`;
    out.push(`[${head}]`);
    const subTables = [];
    for (const [k, v] of Object.entries(cfg)) {
      if (v === undefined || v === null) continue;
      if (typeof v === 'object' && !Array.isArray(v)) subTables.push([k, v]);
      else out.push(`${bareKey(k)} = ${tomlValue(v)}`);
    }
    for (const [k, obj] of subTables) {
      if (!Object.keys(obj).length) continue;
      out.push('', `[${head}.${bareKey(k)}]`);
      for (const [kk, vv] of Object.entries(obj)) out.push(`${bareKey(kk)} = ${tomlValue(vv)}`);
    }
    out.push('');
  }
  return out.join('\n').trim();
}

function stripBlock(text, begin = BEGIN, end = END) {
  const b = text.indexOf(begin);
  const e = text.indexOf(end, b);
  if (b < 0 || e < b) return text;
  return text.slice(0, b).replace(/\n+$/, '\n') + text.slice(e + end.length).replace(/^\n+/, '');
}

/** Remove [mcp_servers.<name>] (and its sub-tables) for the given names, wherever they are. */
function stripTables(text, names) {
  if (!names.length) return text;
  const want = new Set(names);
  const lines = text.split('\n');
  const out = [];
  let skipping = false;
  for (const line of lines) {
    const m = line.match(/^\s*\[\s*([^\[\]]+?)\s*\]\s*(#.*)?$/);
    if (m || /^\s*\[\[/.test(line)) {
      skipping = false;
      if (m) {
        const parts = splitDotted(m[1]);
        if (parts[0] === 'mcp_servers' && parts.length >= 2 && want.has(parts[1])) skipping = true;
      }
    }
    if (!skipping) out.push(line);
  }
  return out.join('\n');
}

function splitDotted(key) {
  const parts = [];
  const re = /\s*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)\s*(?:\.|$)/y;
  let m;
  while (re.lastIndex < key.length && (m = re.exec(key))) {
    const p = m[1];
    parts.push(p.startsWith('"') ? JSON.parse(p) : p.startsWith("'") ? p.slice(1, -1) : p);
  }
  return parts;
}

function backup(file) {
  if (!fs.existsSync(file)) return null;
  const dest = path.join(ensureDir(paths.backupsDir), `codex-config.${Date.now()}.toml`);
  fs.copyFileSync(file, dest);
  return dest;
}

/**
 * Make the managed block contain exactly `servers`. `previouslyManaged` names are
 * also stripped from anywhere in the file, in case another tool rewrote it and lost
 * our markers. Throws (and leaves the file untouched) if the result would not parse
 * or would redefine a server the user owns.
 */
export function writeManagedServers(servers, previouslyManaged = [], file = paths.codexConfig) {
  const cur = readCodexConfig(file);
  if (!cur.ok) throw new Error(cur.error);
  let text = stripTables(stripBlock(cur.text), [...new Set([...previouslyManaged, ...Object.keys(servers)])]);

  // Anything still defined outside our block belongs to the user.
  const userOwned = readTomlKeys(text);
  const clash = Object.keys(servers).filter((n) => userOwned.has(n));
  if (clash.length) throw new Error(`config.toml already defines [mcp_servers.${clash.join('], [mcp_servers.')}] outside duet's block; rename or remove it first.`);

  if (Object.keys(servers).length) {
    text = text.replace(/\n*$/, '\n\n') + `${BEGIN}\n${renderServers(servers)}\n${END}\n`;
  }
  parse(text); // validate before touching disk
  const saved = backup(file);
  ensureDir(path.dirname(file));
  fs.writeFileSync(file + '.duet-tmp', text);
  replacePath(file + '.duet-tmp', file);
  return { backup: saved };
}

/**
 * Remove a block that starts with a line beginning `begin` and ends with `end` (used for the
 * block of cxag, duet's old name). Backs up and validates like every other write.
 * Returns {backup} if it removed something, else null.
 */
export function removeMarkedBlock(begin, end, file = paths.codexConfig) {
  const cur = readCodexConfig(file);
  if (!cur.ok || !cur.text.includes(begin)) return null;
  const text = stripBlock(cur.text, begin, end);
  if (text === cur.text) return null;
  parse(text);
  const saved = backup(file);
  fs.writeFileSync(file + '.duet-tmp', text);
  replacePath(file + '.duet-tmp', file);
  return { backup: saved };
}

function readTomlKeys(text) {
  try { return new Set(Object.keys(parse(text).mcp_servers || {})); } catch { return new Set(); }
}

export const _internals = { stripBlock, stripTables, splitDotted, BEGIN, END };
