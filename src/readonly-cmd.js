// Decide whether a shell command only reads. Used for read-only tasks in the
// Antigravity app, whose agent lists and searches with terminal commands (ls, grep,
// find, git log …) instead of dedicated tools. Conservative: anything not clearly
// read-only (writes, redirections into files, command substitution, subshells,
// running other programs) is refused.

const READERS = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'find', 'fd', 'tree', 'pwd',
  'echo', 'printf', 'file', 'stat', 'du', 'df', 'sort', 'uniq', 'cut', 'tr', 'diff', 'cmp', 'comm',
  'basename', 'dirname', 'realpath', 'readlink', 'which', 'whoami', 'date', 'uname', 'nl', 'column',
  'jq', 'md5', 'md5sum', 'shasum', 'sha1sum', 'sha256sum', 'true', 'test', 'cd', 'git',
  // Windows CMD & PowerShell pure read-only equivalents (matched case-insensitively below).
  'dir', 'type', 'findstr', 'where', 'get-content', 'gc', 'get-childitem', 'gci', 'select-string',
  'sls', 'get-location', 'gl', 'get-item', 'gi', 'get-filehash', 'measure-object', 'select-object',
  'sort-object',
]);
const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'ls-files', 'ls-tree', 'grep', 'blame', 'rev-parse', 'describe', 'shortlog', 'cat-file', 'rev-list']);
// Where a reader may be run from by its full path. A program elsewhere (./ls) only has the name of one.
const SYSTEM_PROGRAM = /^((\/usr(\/local)?|\/opt\/homebrew|\/mingw64)?\/bin\/|[a-z]:[\\/]windows[\\/]system32[\\/])[^\\/]+$/i;
// Options that write a file or run another program, per command: also shortened (--outp) or joined (-ro).
const BAD_OPTIONS = {
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  sort: /^(-[a-z]*o|--o|--com|\/o(u|ut|utp|utpu|utput)?$)/i, // /o: Windows' sort.exe
  tree: /^-[a-z]*o/i,
  rg: /^--(pre|hostname-bin)/,
  fd: /^(-[a-z0-9]*x|--exec)/i,
  file: /^(-[a-zA-Z]*C|--co)/,
  git: /^(--ou|--ext-diff|-O|--op)/,
  printf: /^-v/,
  test: /^-[vR]$/,
};
const SAFE_REDIRECT_TARGETS = new Set(['/dev/null', '&1', '&2', 'nul', '$null']);
const isSafeRedirectTarget = (w) => Boolean(w && SAFE_REDIRECT_TARGETS.has(w.toLowerCase()));

/**
 * Split a command into simple commands (arrays of words), or null if it uses anything risky.
 * On Windows the shell may be PowerShell, cmd or Git Bash, and they disagree about quotes: \" ends a
 * string in PowerShell and not in Bash, ^" is a plain character in cmd, cmd does not know '…', and
 * PowerShell takes curly quotes for quotes. What one shell sees as text another would run, so such
 * commands are refused. Elsewhere on Windows a backslash is just part of a path.
 */
export function parseCommand(cmd, { platform = process.platform } = {}) {
  const windows = platform === 'win32';
  if (windows) {
    cmd = cmd.replace(/\r\n?/g, '\n'); // a lone \r ends a line in PowerShell
    if (/[\\^]["'\n]|[\u2018-\u201f]|[^\S \t\n]|%cmdcmdline/i.test(cmd)) return null;
  }
  const segments = [];
  let words = [];
  let cur = '';
  let inWord = false;
  const endWord = () => { if (inWord) words.push(cur); cur = ''; inWord = false; };
  const endSegment = () => { endWord(); if (words.length) segments.push(words); words = []; };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    const next = cmd[i + 1];
    if (c === "'") {
      const end = cmd.indexOf("'", i + 1);
      if (end < 0) return null;
      if (windows && /[&|<>"\n]/.test(cmd.slice(i + 1, end))) return null;
      cur += cmd.slice(i + 1, end); inWord = true; i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '`' || (cmd[j] === '$' && runsCode(cmd.slice(j + 1), true)) || (windows && cmd[j] === '\n')) return null;
        if (!windows && cmd[j] === '\\' && j + 1 < cmd.length) { j++; if (cmd[j] === '\n') return null; }
        cur += cmd[j];
      }
      if (j >= cmd.length) return null;
      inWord = true; i = j;
    } else if (c === '\\' && !windows) {
      if (next === undefined) return null;
      if (next !== '\n') { cur += next; inWord = true; } else if (inWord) return null; // joins the lines: fine between words, but $\⏎( is $(
      i++;
    } else if (c === '`' || (c === '$' && runsCode(cmd.slice(i + 1), false)) || c === '(' || c === ')' || c === '{' || c === '}') {
      return null; // command substitution, subshells and groups
    } else if (c === '#' && (windows || !inWord)) {
      return null; // a comment: a quote in it is not a quote
    } else if (c === ' ' || c === '\t') {
      endWord();
    } else if (c === '\n' || c === ';') {
      endSegment();
    } else if (c === '|') {
      endSegment();
      if (next === '|') i++;
    } else if (c === '&') {
      if (next === '&') { endSegment(); i++; } else if (next === '>') {
        // &>file
        i++;
        const t = readTarget(cmd, i + 1, windows);
        if (!t || t.word.startsWith('&') || !isSafeRedirectTarget(t.word)) return null;
        i = t.end - 1;
      } else return null; // background job
    } else if (c === '>' || c === '<') {
      if (c === '<' && next === '(') return null; // process substitution
      if (c === '>' && inWord && !/^\d+$/.test(cur)) return null; // a>b without a space: unclear, refuse
      const fd = inWord ? cur : '';
      cur = ''; inWord = false;
      let j = i + 1;
      if (cmd[j] === c) j++; // >> or <<
      if (c === '<' && cmd[i + 1] === '<') return null; // here-docs
      const t = readTarget(cmd, j, windows);
      if (!t || (j > i + 1 && t.word.startsWith('&'))) return null; // zsh: >>&1 writes a file named 1
      if (c === '>' && !isSafeRedirectTarget(t.word)) return null; // writes a file
      if (fd && !/^\d+$/.test(fd)) return null;
      i = t.end - 1;
    } else {
      cur += c; inWord = true;
    }
  }
  endSegment();
  return segments;
}

/**
 * Whether what follows a `$` can run code or hide a quote: $(…), $[…], $'…', and ${…} other than a
 * plain name. `$_` is the last word of the command before, so it can bring in an option unseen.
 */
const runsCode = (rest, quoted) => /^[([]|^_(?!\w)|^\{(?!(?!_\})[A-Za-z_]\w*\})/.test(rest) || (!quoted && /^['"]/.test(rest));

function readTarget(cmd, from, windows) {
  let i = from;
  while (cmd[i] === ' ' || cmd[i] === '\t') i++;
  if (cmd[i] === '#') return null; // <# … #> is a comment in PowerShell
  const nothing = windows && cmd.slice(i).match(/^\$null(?=[\s;|&)]|$)/i); // PowerShell's /dev/null
  if (nothing) return { word: nothing[0], end: i + nothing[0].length };
  let word = '';
  for (; i < cmd.length && !/[ \t\n;|&<>()]/.test(cmd[i]); i++) {
    if (/[$`"'{}]/.test(cmd[i])) return null;
    word += cmd[i];
  }
  // "&1" / "&2" after ">" come through as "&" + digit
  if (!word && cmd[i] === '&' && /^\d([ \t\n;|&<>]|$)/.test(cmd.slice(i + 1, i + 3))) { word = '&' + cmd[i + 1]; i += 2; }
  return word ? { word, end: i } : null;
}

/** True only for commands that clearly just read. */
export function isReadOnlyCommand(cmd, { platform = process.platform } = {}) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const segments = parseCommand(cmd, { platform });
  if (!segments?.length) return false;
  for (const words of segments) {
    if (/[\\/]/.test(words[0]) && !SYSTEM_PROGRAM.test(words[0])) return false;
    const rawName = words[0].split(/[\\/]/).pop();
    const name = rawName.toLowerCase().replace(/\.exe$/i, '');
    if (!READERS.has(name)) return false; // also refuses VAR=value prefixes
    const bad = BAD_OPTIONS[name];
    const args = words.slice(1);
    // Windows: Git Bash drops a backslash and cmd a caret, and cmd splits '…' at its spaces.
    if (platform === 'win32') args.push(...args.flatMap((w) => w.split(/\s+/)).map((w) => w.replace(/[\\^"']/g, '')));
    if (bad && args.some((w) => bad.test(w))) return false;
    if (args.some((w) => /^--output\b/i.test(w))) return false;
    if (name === 'uniq' && words.slice(1).filter((w, i, all) => (w === '-' || !w.startsWith('-')) && !/^-[a-z]*[fsw]$/i.test(all[i - 1] || '')).length > 1) return false; // the second file is written
    if (name === 'git') {
      let k = 1;
      // Global options that only select where/how to read.
      while (k < words.length && /^(-C|--no-pager|--git-dir=.*|--work-tree=.*|-P)$/.test(words[k])) k += words[k] === '-C' ? 2 : 1;
      if (!GIT_READS.has(words[k])) return false;
      if (words[k] === 'grep' && args.some((w) => /^-[a-zA-Z]*O/.test(w))) return false; // opens the files in a program
    }
  }
  return true;
}
