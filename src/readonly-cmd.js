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
// Options that write a file or run another program, per command.
const BAD_OPTIONS = {
  find: /^-(exec|execdir|ok|okdir|delete|fprint|fprint0|fprintf|fls)$/,
  sort: /^(-o|--output)/,
  tree: /^-o$/,
  rg: /^--pre/,
  fd: /^(-x|-X|--exec|--exec-batch)/,
  git: /^(--output|--ext-diff|-O|--open-files-in-pager)/,
};
const SAFE_REDIRECT_TARGETS = new Set(['/dev/null', '&1', '&2', 'nul', '$null']);
const isSafeRedirectTarget = (w) => Boolean(w && SAFE_REDIRECT_TARGETS.has(w.toLowerCase()));

/** Split a command into simple commands (arrays of words), or null if it uses anything risky. */
export function parseCommand(cmd) {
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
      cur += cmd.slice(i + 1, end); inWord = true; i = end;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '`' || (cmd[j] === '$' && cmd[j + 1] === '(')) return null;
        if (cmd[j] === '\\' && j + 1 < cmd.length) { cur += cmd[j + 1]; j++; } else cur += cmd[j];
      }
      if (j >= cmd.length) return null;
      inWord = true; i = j;
    } else if (c === '\\') {
      if (next === undefined) return null;
      cur += next; inWord = true; i++;
    } else if (c === '`' || (c === '$' && next === '(') || c === '(' || c === ')' || c === '{' || c === '}') {
      return null; // command substitution, subshells and groups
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
        const t = readTarget(cmd, i + 1);
        if (!t || !isSafeRedirectTarget(t.word)) return null;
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
      const t = readTarget(cmd, j);
      if (!t) return null;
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

function readTarget(cmd, from) {
  let i = from;
  while (cmd[i] === ' ' || cmd[i] === '\t') i++;
  let word = '';
  for (; i < cmd.length && !/[\s;|&<>()]/.test(cmd[i]); i++) {
    if (cmd[i] === '$' || cmd[i] === '`' || cmd[i] === '"' || cmd[i] === "'") return null;
    word += cmd[i];
  }
  // "&1" / "&2" after ">" come through as "&" + digit
  if (!word && cmd[i] === '&' && /\d/.test(cmd[i + 1] || '')) { word = '&' + cmd[i + 1]; i += 2; }
  return word ? { word, end: i } : null;
}

/** True only for commands that clearly just read. */
export function isReadOnlyCommand(cmd) {
  if (typeof cmd !== 'string' || !cmd.trim()) return false;
  const segments = parseCommand(cmd);
  if (!segments?.length) return false;
  for (const words of segments) {
    const rawName = words[0].split(/[\\/]/).pop();
    const name = rawName.toLowerCase().replace(/\.exe$/i, '');
    if (!READERS.has(name)) return false; // also refuses VAR=value prefixes
    const bad = BAD_OPTIONS[name];
    if (bad && words.slice(1).some((w) => bad.test(w))) return false;
    if (words.slice(1).some((w) => /^--output\b/i.test(w))) return false;
    if (name === 'git') {
      let k = 1;
      // Global options that only select where/how to read.
      while (k < words.length && /^(-C|--no-pager|--git-dir=.*|--work-tree=.*|-P)$/.test(words[k])) k += words[k] === '-C' ? 2 : 1;
      if (!GIT_READS.has(words[k])) return false;
    }
  }
  return true;
}
