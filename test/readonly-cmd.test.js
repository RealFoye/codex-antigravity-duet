// The read-only command check decides which terminal commands a read-only task in
// the Antigravity app may run. It must refuse anything that could change something.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isReadOnlyCommand } from '../src/readonly-cmd.js';

/** The answer must be the same under the rules for macOS and Linux and those for Windows, wherever the test runs. */
const everywhere = (cmd, expected) => {
  for (const platform of ['darwin', 'linux', 'win32']) assert.equal(isReadOnlyCommand(cmd, { platform }), expected, `${platform}: ${cmd}`);
};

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
    'grep -E "x|y" file',
    '/usr/bin/grep -c . a.txt b.txt',
    'dir src',
    'type README.md',
    'findstr /n TODO src',
    'Get-Content README.md',
    'Get-ChildItem -Recurse src',
    'Select-String -Pattern TODO src',
    'git status 2>NUL',
  ]) everywhere(cmd, true);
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
  ]) everywhere(cmd, false);
});

test('what a shell would run is refused, also when it looks like text', () => {
  for (const cmd of [
    'echo hi # "\nrm x\n"', // the quote is in a comment
    "echo $'\\'' ; rm x ; echo \\'", // $'…' ends elsewhere than '…'
    'echo \'$(rm x)\'; echo "${_@P}"',
    'echo "${(e):-\\$(rm x)}"',
    "echo 'a[$(rm x)]'; echo $[_]",
    'echo --output=f; git log $_',
    "test -v 'a[$(rm x)]'",
    "printf -v 'a[$(rm x)]' x",
    'echo hi >&1x', 'echo hi >&1\rx', 'echo hi >>&1', 'echo hi &>&1',
    'echo hi \\\n#"\nrm x\n"', 'git log "-\\\n-output=f"', 'echo "$\\\n(rm x)"', "echo $\\\n'\\'' ; rm x ; echo \\'", // joined lines
    './ls', 'tools/cat a.txt', '/tmp/ls', '/usr/bin/../../tmp/ls', // only the name of a reading command
  ]) everywhere(cmd, false);
  for (const cmd of ['echo "$HOME ${HOME}/a"', 'cat $HOME/a.txt', "grep '#include' a.c", 'git show HEAD:a.txt', 'ls 2>&1', 'ls >/dev/null 2>&1 | wc -l', 'ls &>/dev/null']) everywhere(cmd, true);
});

test('options that write a file or run a program are refused, however they are written', () => {
  for (const cmd of [
    'sort -ro out in', 'sort --outp=out in', 'sort --compress-program=./x a', 'uniq a.txt b.txt', 'uniq -c - b.txt', 'tree -ao f',
    'file -C -m x', 'fd -Hx rm', 'rg --hostname-bin=./x --hyperlink-format=default a', 'git diff --outp=x', 'git grep --open=./x a', 'git grep -nO./x a',
  ]) everywhere(cmd, false);
  for (const cmd of ['sort -rn a', 'sort -t , -k 2 a', 'uniq -c a.txt', 'uniq -f 1 a.txt', 'tree -a --noreport', 'file -b a', 'fd -H a', 'git log -STODO --oneline', 'git grep -n TODO']) everywhere(cmd, true);
});

test('what cmd would read differently is allowed only where cmd is not a shell', () => {
  for (const cmd of ["grep -E 'x|y' file", 'grep -n x \\\n  a.txt']) {
    for (const platform of ['darwin', 'linux']) assert.equal(isReadOnlyCommand(cmd, { platform }), true, cmd);
    assert.equal(isReadOnlyCommand(cmd, { platform: 'win32' }), false, cmd);
  }
});
