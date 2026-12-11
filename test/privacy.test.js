// The privacy check runs with every `npm test`: what would be committed must not contain
// personal paths, email addresses or secrets.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { audit } from '../scripts/privacy-audit.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'duet-privacy-'));
after(() => fs.rmSync(TMP, { recursive: true, force: true }));

test('this repository has nothing personal in what would be committed', () => {
  const { findings, scanned } = audit(ROOT);
  assert.ok(scanned > 20);
  assert.deepEqual(findings, []);
});

test('personal paths, emails and secrets are caught; placeholders are not', () => {
  // Built at run time, so this file itself stays clean.
  const home = ['', 'Users', 'alice', 'secret-project', ''].join('/');
  const mail = ['alice.w', 'gmail.com'].join('@');
  const key = 'sk-' + 'a1B2c3D4'.repeat(4);
  const gh = 'ghp_' + 'x'.repeat(36);
  execFileSync('git', ['init', '-q', TMP]);
  fs.writeFileSync(path.join(TMP, 'leaky.md'), [
    `Clone it into ${home}`,
    `Mail ${mail} for access`,
    `OPENAI_API_KEY=${key}`,
    `token: ${gh}`,
    'Example: /Users/me/project and test@example.com and 1+someone@users.noreply.github.com are fine',
    `kept on purpose: ${mail} <!-- privacy-audit: ignore -->`,
  ].join('\n'));
  fs.writeFileSync(path.join(TMP, '.gitignore'), 'ignored.md\n');
  fs.writeFileSync(path.join(TMP, 'ignored.md'), `${mail}\n`);
  const { findings } = audit(TMP);
  assert.equal(findings.length, 4, findings.join('\n'));
  assert.match(findings[0], /^leaky\.md:1 \[personal home path\]/);
  assert.match(findings[1], /^leaky\.md:2 \[email address\]/);
  assert.match(findings[2], /^leaky\.md:3 \[OpenAI \/ Anthropic key\] sk-a1B…/);
  assert.doesNotMatch(findings.join('\n'), new RegExp(key), 'secrets are not printed in full');
  assert.match(findings[3], /^leaky\.md:4 \[GitHub token\]/);
});
