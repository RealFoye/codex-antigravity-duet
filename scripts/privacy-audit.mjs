#!/usr/bin/env node
// Privacy check: scan the files that would be committed (tracked, plus new files that are not
// ignored) for personal paths, email addresses and secrets. Exit 1 if anything is found.
//   node scripts/privacy-audit.mjs [repo folder]
// A line that must keep such text can say "privacy-audit: ignore".
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = path.resolve(process.argv[2] || path.join(path.dirname(fileURLToPath(import.meta.url)), '..'));

// Names that are placeholders, not people.
const PLACEHOLDER_USERS = new Set(['me', 'you', 'user', 'username', 'name', 'someone', 'example', 'shared', 'runner', 'runneradmin', '<you>', '<user>', '<name>', '$user', '${user}', 'xxx']);
const ALLOWED_EMAIL = /@(example\.(com|org|net)|users\.noreply\.github\.com|localhost)$/i;

const CHECKS = [
  { label: 'personal home path', re: /(?:\/Users\/|\/home\/|[A-Z]:\\Users\\)([^/\\\s'"`)<>]+)[/\\]/g, keep: (m) => !PLACEHOLDER_USERS.has(m[1].toLowerCase()) },
  { label: 'email address', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/g, keep: (m) => !ALLOWED_EMAIL.test(m[0]) },
  { label: 'OpenAI / Anthropic key', re: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}/g },
  { label: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{30,}|\bgithub_pat_[A-Za-z0-9_]{30,}/g },
  { label: 'Google API key', re: /\bAIza[0-9A-Za-z_-]{35}\b/g },
  { label: 'AWS access key', re: /\bAKIA[0-9A-Z]{16}\b/g },
  { label: 'Slack token', re: /\bxox[abprs]-[A-Za-z0-9-]{10,}/g },
  { label: 'private key', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
];

const mask = (s) => (s.length > 12 ? `${s.slice(0, 6)}…${s.slice(-3)}` : s);

/** The files to scan: what git would commit, or (outside a git checkout, e.g. a downloaded ZIP) every file. */
function filesOf(dir) {
  try {
    return execFileSync('git', ['-C', dir, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
      .split('\0').filter(Boolean);
  } catch {
    const out = [];
    const walk = (rel) => {
      for (const e of fs.readdirSync(path.join(dir, rel), { withFileTypes: true })) {
        if (['.git', 'node_modules', '.DS_Store'].includes(e.name)) continue;
        const r = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) walk(r); else if (e.isFile()) out.push(r);
      }
    };
    walk('');
    return out;
  }
}

export function audit(dir) {
  const list = filesOf(dir);
  const findings = [];
  let scanned = 0;
  for (const rel of list) {
    const file = path.join(dir, rel);
    let buf;
    try { buf = fs.readFileSync(file); } catch { continue; } // deleted, or a folder (submodule)
    if (buf.includes(0)) continue; // binary
    scanned += 1;
    const lines = buf.toString('utf8').split('\n');
    lines.forEach((line, i) => {
      if (line.includes('privacy-audit: ignore')) return;
      for (const c of CHECKS) {
        for (const m of line.matchAll(c.re)) {
          if (c.keep && !c.keep(m)) continue;
          findings.push(`${rel}:${i + 1} [${c.label}] ${c.label.includes('key') || c.label.includes('token') ? mask(m[0]) : m[0]}`);
        }
      }
    });
  }
  return { findings, scanned };
}

if (path.resolve(process.argv[1] || '') === fileURLToPath(import.meta.url)) {
  const { findings, scanned } = audit(root);
  if (findings.length) {
    console.log(`PRIVACY CHECK FAILED: ${findings.length} finding(s) in ${scanned} files:`);
    for (const f of findings) console.log(`  ${f}`);
    console.log('\nRemove them, or mark a line that must keep the text with "privacy-audit: ignore".');
    process.exit(1);
  }
  console.log(`Privacy check passed: ${scanned} files, nothing personal found.`);
}
