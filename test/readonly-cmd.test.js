// The read-only command check decides which terminal commands a read-only task in
// the Antigravity app may run. It must refuse anything that could change something.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyCommand } from '../src/readonly-cmd.js';

test('plain reading commands, pipes and harmless redirections are allowed', () => {
  for (const cmd of [
    'ls -la',
    'ls -1 | wc -l',
    'cat README.md',
    'grep -rn "TODO" src | head -20',
    'rg -n "foo bar" --glob "*.js"',
    'find . -name "*.md" -not -path "./node_modules/*"',
    'git log --oneline -20',
    'git -C /tmp/x diff HEAD~1 -- src/a.js',
    'git --no-pager show HEAD:README.md',
    'cd src && ls',
    'wc -l src/*.js 2>/dev/null',
    'grep foo a.txt 2>&1 | sort | uniq -c',
    'head -n 50 < notes.txt',
    'echo "a > b; c"',
    "grep -E 'x|y' file",
    '/usr/bin/grep -c . a.txt b.txt',
    'dir src',
    'type README.md',
    'findstr /n TODO src',
    'Get-Content README.md',
    'Get-ChildItem -Recurse src',
    'Select-String -Pattern TODO src',
    'git status 2>NUL',
  ]) assert.equal(isReadOnlyCommand(cmd), true, cmd);
});

test('anything that writes, deletes or runs other programs is refused', () => {
  for (const cmd of [
    'touch d.txt',
    'rm -rf build',
    'echo hi > out.txt',
    'echo hi >> out.txt',
    'cat a.txt>b.txt',
    'ls &> list.txt',
    'cat a | tee b',
    'sed -i s/a/b/ file',
    'awk \'{print > "x"}\' f',
    'find . -name "*.tmp" -delete',
    'find . -exec rm {} \\;',
    'sort -o sorted.txt data.txt',
    'git commit -am x',
    'git checkout -- .',
    'git push',
    'git -c core.pager=sh log',
    'git diff --output=x.patch',
    'git grep -O foo',
    'rg --pre ./script foo',
    'ls $(rm -rf /)',
    'ls `whoami`',
    'echo "$(touch x)"',
    '(cd /tmp && rm x)',
    'ls & rm x',
    'FOO=1 ls',
    'npm test',
    'python3 -c "print(1)"',
    'xargs rm < list',
    'cat <<EOF\nx\nEOF',
    'diff <(ls a) <(ls b)',
    'echo "unterminated',
    'Set-Content out.txt "hi"',
    'Get-Content a.txt > b.txt',
    'Remove-Item -Recurse build',
    'powershell -Command "Remove-Item x"',
    'cmd /c del a.txt',
    '',
  ]) assert.equal(isReadOnlyCommand(cmd), false, cmd);
});
