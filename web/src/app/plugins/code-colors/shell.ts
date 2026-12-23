/* eslint-disable no-use-before-define */
// Shells, and the files that hold shell commands: sessions with a prompt,
// Dockerfiles, makefiles.

import { Heredoc, readHeredoc } from './codeStep';
import { isDigit, isLetter, isSpace, Kind, NEWLINE, Scanner, Step } from './scanner';

type ShellState = {
  /** The next word is a command. */
  command: boolean;
  close: string;
  depth: number;
  heredocs: Heredoc[];
  /** `$(NAME)` is a variable, as in a makefile. */
  make: boolean;
};
export const shellState = (command = true, close = '', make = false): ShellState => ({
  command,
  close,
  depth: 0,
  heredocs: [],
  make,
});

const words = (list: string) => new Set(list.split(' '));
/** After these comes another command. */
const BEFORE_COMMAND = words('if then else elif while until do time coproc begin and or not !');
const KEYWORDS = words(
  'for in case esac fi done select function end switch return break continue exit local export declare typeset readonly unset set shift source alias eval trap [[ ]] { }'
);
const RUNS_COMMAND = words('sudo doas env exec nohup command builtin xargs nice time');

const ENDS_WORD = new Uint8Array(128);
Array.from(' \t\r\n|&;()<>"\'`$\\').forEach((c) => {
  ENDS_WORD[c.charCodeAt(0)] = 1;
});

const DOUBLE = 34;
const SINGLE = 39;
const TICK = 96;
const DOLLAR = 36;

/** `$name`, `${name}`, `$1`, `$?`; false when the dollar is only a sign. */
const readVariable = (s: Scanner): boolean => {
  const n = s.at(1);
  if (n === 123) {
    const close = s.find('}', s.pos, s.lineEnd());
    s.takeTo(close < 0 ? s.pos + 2 : close + 1, Kind.Variable);
    return true;
  }
  if (isLetter(n)) s.takeTo(s.wordEnd('', s.pos + 1), Kind.Variable);
  else if (isDigit(n) || '?!@#*-$'.includes(s.code[s.pos + 1] ?? ' ')) s.take(2, Kind.Variable);
  else return false;
  return true;
};

export const shellStep: Step = (s, frame) => {
  const state = frame.state as ShellState;
  const { code } = s;
  const c = s.at();
  if (c === NEWLINE) {
    s.take(1);
    state.command = true;
    const { heredocs } = state;
    state.heredocs = [];
    heredocs.forEach((heredoc) => readHeredoc(s, heredoc));
    return;
  }
  if (s.spaces(false)) return;
  if (state.close && s.sees(state.close) && state.depth === 0) {
    s.take(state.close.length, Kind.Meta);
    s.pop();
    return;
  }
  const before = s.at(-1);
  switch (c) {
    case 35:
      if (s.pos === 0 || isSpace(before) || before === 59 || before === 40) {
        s.takeTo(s.lineEnd(), Kind.Comment);
        return;
      }
      break;
    case SINGLE:
      s.quoted(1, "'", true, -1);
      state.command = false;
      return;
    case DOUBLE:
      s.take(1, Kind.String);
      // eslint-disable-next-line @typescript-eslint/no-use-before-define
      s.push(quotedStep, state.make);
      state.command = false;
      return;
    case TICK:
      s.take(1, Kind.Meta);
      if (state.close !== '`') s.push(shellStep, shellState(true, '`'));
      return;
    case DOLLAR:
      if (s.at(1) === 40 && state.make) {
        const close = s.find(')', s.pos, s.lineEnd());
        s.takeTo(close < 0 ? s.pos + 2 : close + 1, Kind.Variable);
      } else if (s.at(1) === 40) {
        const sum = s.at(2) === 40;
        s.take(2, Kind.Meta);
        s.push(shellStep, shellState(!sum, ')'));
      } else if (s.at(1) === SINGLE) s.quoted(2, "'", true);
      else if (!readVariable(s)) s.take(1);
      state.command = false;
      return;
    case 92:
      s.take(2);
      return;
    case 40:
      state.depth += 1;
      state.command = true;
      s.take(1);
      return;
    case 41:
      state.depth = Math.max(0, state.depth - 1);
      state.command = true;
      s.take(1);
      return;
    case 59:
    case 124:
    case 38:
      state.command = !(c === 38 && (before === 62 || before === 60));
      s.take(1);
      return;
    case 60:
      if (s.at(1) === 60 && s.at(2) !== 60 && s.at(2) !== 61) {
        const indented = s.at(2) === 45 || s.at(2) === 126;
        s.take(indented ? 3 : 2);
        s.spaces(false);
        const quote = s.at() === SINGLE || s.at() === DOUBLE ? 1 : 0;
        const from = s.pos + quote;
        const to = s.wordEnd('-.', from);
        if (to > from && isLetter(code.charCodeAt(from))) {
          state.heredocs.push({ tag: code.slice(from, to), indented });
          s.takeTo(to + quote, Kind.Meta);
        }
        return;
      }
      s.take(s.at(1) === 60 ? 3 : 1);
      return;
    case 62:
      s.take(1);
      return;
    default:
  }
  let to = s.pos;
  let equals = -1;
  while (to < s.end) {
    const n = code.charCodeAt(to);
    if (n < 128 && ENDS_WORD[n] === 1) break;
    if (n === 61 && equals < 0) equals = to;
    to += 1;
  }
  if (to === s.pos) {
    s.take(1);
    return;
  }
  const word = to - s.pos <= 24 ? code.slice(s.pos, to) : '';
  if (state.command) {
    if (equals > s.pos && isLetter(c)) {
      s.takeTo(equals, Kind.Variable);
      s.take(1);
      // The value is read as the words of any command; the command is yet to come.
      if (to > s.pos) s.takeTo(to);
      return;
    }
    if (code.charCodeAt(to) === 41 && !state.close) {
      // `name)` in a `case`
      s.takeTo(to, Kind.String);
      return;
    }
    if (BEFORE_COMMAND.has(word)) s.takeTo(to, Kind.Keyword);
    else {
      state.command = RUNS_COMMAND.has(word);
      s.takeTo(to, KEYWORDS.has(word) ? Kind.Keyword : Kind.Function);
      if (word === '{') state.command = true;
    }
    return;
  }
  if (c === 45 && to > s.pos + 1) s.takeTo(equals > 0 ? equals : to, Kind.Property);
  else if (isDigit(c) && to - s.pos < 12 && s.wordEnd('.') === to) s.takeTo(to, Kind.Number);
  else if (word === 'in' || word === ']]') s.takeTo(to, Kind.Keyword);
  else if (equals > 0 && isLetter(c)) {
    s.takeTo(equals, Kind.Variable);
    s.take(1);
    s.takeTo(to);
  } else s.takeTo(to);
};

const quotedStep: Step = (s, frame) => {
  const { code } = s;
  let to = s.pos;
  while (to < s.end) {
    const c = code.charCodeAt(to);
    if (c === 92) to += 2;
    else if (c === DOUBLE) {
      s.takeTo(to + 1, Kind.String);
      s.pop();
      return;
    } else if (c === DOLLAR || c === TICK) {
      s.takeTo(to, Kind.String);
      if (c === TICK || (s.at(1) === 40 && !frame.state)) {
        s.take(c === TICK ? 1 : 2, Kind.Meta);
        s.push(shellStep, shellState(true, c === TICK ? '`' : ')'));
      } else if (s.at(1) === 40 || !readVariable(s)) s.take(1, Kind.String);
      return;
    } else to += 1;
  }
  s.takeTo(to, Kind.String);
};

/** How long the prompt at the start of a line is, or 0. */
const promptLength = (s: Scanner): number => {
  const eol = Math.min(s.lineEnd(), s.pos + 120);
  const { code, pos } = s;
  if ('$#>%❯➜λ'.includes(code[pos] ?? ' ') && code[pos + 1] === ' ') return 2;
  // `name@host:~/folder$ ` and `PS C:\folder> `
  const named =
    s.sees('PS ') ||
    /^[\w.-]*@/.test(code.slice(pos, pos + 40)) ||
    code[pos] === '[' ||
    code[pos] === '(';
  if (
    !named &&
    !(isLetter(code.charCodeAt(pos)) && code[pos + 1] === ':' && code[pos + 2] === '\\')
  )
    return 0;
  for (let to = pos; to < eol; to += 1) {
    if ('$#>%'.includes(code[to]) && (code[to + 1] === ' ' || code[to] === '>')) {
      return to + (code[to + 1] === ' ' ? 2 : 1) - pos;
    }
  }
  return 0;
};

/**
 * The end of a command that may go on after a `\` at the end of its lines;
 * comments between them do not end it when `comments` is set.
 */
const commandEnd = (s: Scanner, from: number, comments = false): number => {
  const { code } = s;
  let start = from;
  let eol = s.lineEnd(from);
  while (eol < s.end) {
    const last = code[eol - 1] === '\r' ? eol - 2 : eol - 1;
    let goesOn = last >= start && code[last] === '\\';
    if (!goesOn && comments && start > from) {
      let at = start;
      while (at < eol && isSpace(code.charCodeAt(at))) at += 1;
      goesOn = code[at] === '#';
    }
    if (!goesOn) break;
    start = eol + 1;
    eol = s.lineEnd(start);
  }
  return eol;
};

/** Commands after a prompt, with what they print. */
export const sessionStep: Step = (s, frame) => {
  const state = frame.state as { prompts?: boolean };
  if (state.prompts === undefined) {
    // Without a prompt anywhere at the start it is a plain list of commands.
    state.prompts = promptLength(s) > 0;
  }
  if (!state.prompts) {
    s.push(shellStep, shellState());
    return;
  }
  const length = promptLength(s);
  if (length > 0) {
    s.take(length, Kind.Meta);
    s.push(shellStep, shellState(), commandEnd(s, s.pos));
    return;
  }
  s.takeTo(s.lineEnd() + 1);
};

const RUNS = words('run cmd entrypoint shell healthcheck onbuild');

export const dockerStep: Step = (s) => {
  if (s.spaces()) return;
  if (s.at() === 35) {
    s.takeTo(s.lineEnd(), Kind.Comment);
    return;
  }
  const to = s.wordEnd();
  const word = to - s.pos < 20 ? s.code.slice(s.pos, to).toLowerCase() : '';
  s.takeTo(Math.max(to, s.pos + 1), to > s.pos ? Kind.Keyword : Kind.Plain);
  if (to >= s.end) return;
  const end = commandEnd(s, s.pos, true);
  s.spaces(false);
  if (word === 'from') {
    // `FROM image AS name`
    const as = s.code
      .slice(s.pos, Math.min(end, s.pos + 300))
      .toLowerCase()
      .indexOf(' as ');
    if (as >= 0) {
      s.takeTo(s.pos + as + 1);
      s.take(2, Kind.Keyword);
    }
  }
  if (s.pos < end) s.push(shellStep, shellState(RUNS.has(word) && s.at() !== 91), end);
};

const MAKE_WORDS = words(
  'ifeq ifneq ifdef ifndef else endif include -include sinclude define endef export unexport override private vpath'
);

export const makeStep: Step = (s) => {
  const c = s.at();
  if (c === 9) {
    s.take(1);
    s.push(shellStep, shellState(true, '', true), commandEnd(s, s.pos));
    return;
  }
  if (s.spaces()) return;
  if (c === 35) {
    s.takeTo(s.lineEnd(), Kind.Comment);
    return;
  }
  const eol = s.lineEnd();
  const word = s.wordEnd('-.');
  if (word - s.pos < 12 && MAKE_WORDS.has(s.code.slice(s.pos, word))) s.takeTo(word, Kind.Keyword);
  else {
    let to = s.pos;
    let depth = 0;
    while (to < eol) {
      const n = s.code[to];
      if (n === '(' || n === '{') depth += 1;
      else if (n === ')' || n === '}') depth -= 1;
      else if (depth <= 0 && (n === '=' || n === ':')) break;
      to += 1;
    }
    const target = s.code[to] === ':' && !'=:'.includes(s.code[to + 1] ?? ' ');
    if (to < eol) {
      while (to > s.pos && ' \t?+!'.includes(s.code[to - 1])) to -= 1;
      s.takeTo(to, target ? Kind.Function : Kind.Variable);
    }
  }
  s.push(shellStep, shellState(false, '', true), commandEnd(s, s.pos));
};
