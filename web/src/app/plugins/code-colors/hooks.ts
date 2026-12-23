/* eslint-disable no-param-reassign */
// What some languages have that the common rules cannot say.

import { CodeState, Quote, Rules, readHeredoc } from './codeStep';
import { isDigit, isLetter, isSpace, isUpper, isWord, Kind, NEWLINE, Scanner } from './scanner';

export type Hook = NonNullable<Rules['hook']>;

export const hooks =
  (...all: Hook[]): Hook =>
  (s, c, state) =>
    all.some((hook) => hook(s, c, state));

const QUOTE = 39;

/** `'x'` is a character; a quote before a word (a lifetime, a type) has its own kind. */
export const character =
  (otherwise: Kind = Kind.Type): Hook =>
  (s, c) => {
    if (c !== QUOTE) return false;
    if (s.at(1) === 92) s.quoted(1, "'", false);
    else if (s.at(2) === QUOTE) s.take(3, Kind.String);
    else if (s.at(3) === QUOTE && s.at(1) >= 0xd800) s.take(4, Kind.String);
    else if (isLetter(s.at(1))) s.takeTo(s.wordEnd('', s.pos + 1), otherwise);
    else s.take(1);
    s.value = true;
    return true;
  };

/** `[=[ ... ]=]` */
export const longBrackets: Hook = (s, c) => {
  const comment = c === 45 && s.sees('--[');
  if (!comment && c !== 91) return false;
  const from = s.pos + (comment ? 3 : 1);
  let to = from;
  while (s.code[to] === '=' && to - from < 12) to += 1;
  if (s.code[to] !== '[') return false;
  s.between(
    s.code.slice(s.pos, to + 1),
    `]${'='.repeat(to - from)}]`,
    comment ? Kind.Comment : Kind.String
  );
  s.value = true;
  return true;
};

/** Reads from an opening bracket to the one that closes it; the end when there is none. */
const bracketEnd = (s: Scanner, from: number): number => {
  const open = s.code[from];
  const close =
    ({ '(': ')', '[': ']', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
  let depth = 0;
  for (let to = from; to < s.end; to += 1) {
    const c = s.code[to];
    if (c === '\\') to += 1;
    else if (c === close && (close !== open || to > from)) {
      depth -= 1;
      if (depth <= 0) return to + 1;
    } else if (c === open) depth += 1;
  }
  return s.end;
};

/** `#[derive(Debug)]` */
export const rustAttribute: Hook = (s, c) => {
  if (c !== 35) return false;
  const at = s.at(1) === 33 ? 2 : 1;
  if (s.at(at) !== 91) return false;
  s.takeTo(bracketEnd(s, s.pos + at), Kind.Meta);
  return true;
};

/** `r#"..."#`, with as many signs as it takes. */
export const rawHashes =
  (prefixes: string): Hook =>
  (s, c) => {
    let at = 0;
    if (prefixes.includes(s.code[s.pos]) && !isWord(s.at(-1))) {
      while (at < 3 && prefixes.includes(s.code[s.pos + at] ?? ' ')) at += 1;
    } else if (c !== 35 || prefixes !== '') return false;
    let hashes = 0;
    while (s.at(at + hashes) === 35 && hashes < 12) hashes += 1;
    if (s.at(at + hashes) !== 34 || (hashes === 0 && at === 0)) return false;
    s.between(s.code.slice(s.pos, s.pos + at + hashes + 1), `"${'#'.repeat(hashes)}`, Kind.String);
    s.value = true;
    return true;
  };

/** `R"(...)"` */
export const cppRaw: Hook = (s, c) => {
  if (c !== 82 || s.at(1) !== 34 || isWord(s.at(-1))) return false;
  let to = s.pos + 2;
  while (to < s.pos + 18 && isWord(s.code.charCodeAt(to))) to += 1;
  if (s.code[to] !== '(') return false;
  s.between(s.code.slice(s.pos, to + 1), `)${s.code.slice(s.pos + 2, to)}"`, Kind.String);
  return true;
};

/** A quoted text before `:` is a name. */
export const quotedNames: Hook = (s, c) => {
  if (c !== 34 && c !== QUOTE) return false;
  const { code } = s;
  let to = s.pos + 1;
  while (to < s.end) {
    const n = code.charCodeAt(to);
    if (n === 92) to += 1;
    else if (n === c || n === NEWLINE) break;
    to += 1;
  }
  let next = to + 1;
  while (next < s.end && next < to + 20 && isSpace(code.charCodeAt(next))) next += 1;
  s.takeTo(to + 1, code[next] === ':' ? Kind.Property : Kind.String);
  return true;
};

/** `name:` and `:name` */
export const symbols =
  (after = true): Hook =>
  (s, c) => {
    if (c === 58) {
      if (s.at(1) === 58) {
        s.take(2);
        return true;
      }
      if (s.at(-1) === 58 || (!isLetter(s.at(1)) && s.at(1) !== 34)) return false;
      if (s.value && !isSpace(s.at(-1)) && s.at(-1) !== 40) return false;
      if (s.at(1) === 34) s.quoted(2, '"', false, 92, Kind.Constant);
      else s.takeTo(s.wordEnd('?!', s.pos + 1), Kind.Constant);
      s.value = true;
      return true;
    }
    if (!after || !isLetter(c) || isWord(s.at(-1))) return false;
    const to = s.wordEnd('?!');
    if (s.code[to] !== ':' || s.code[to + 1] === ':' || !isSpace(s.code.charCodeAt(to + 1)))
      return false;
    s.takeTo(to + 1, Kind.Constant);
    s.value = false;
    return true;
  };

type Pending = { tag: string; indented: boolean };
/** `<<~EOS` and what comes after its line. */
export const heredoc =
  (open: string, bare: boolean): Hook =>
  (s, c, state) => {
    const extra = (state.extra ??= {}) as { heredocs?: Pending[] };
    if (c === 60 && s.sees(open) && !(bare && s.value)) {
      let at = open.length;
      const signed = s.code[s.pos + at] === '~' || s.code[s.pos + at] === '-';
      if (signed) at += 1;
      while (s.code[s.pos + at] === ' ' && open.length > 2) at += 1;
      const quote = '"\'`'.includes(s.code[s.pos + at] ?? ' ') ? 1 : 0;
      const from = s.pos + at + quote;
      if (
        !isLetter(s.code.charCodeAt(from)) ||
        (!signed && !quote && !isUpper(s.code.charCodeAt(from)))
      )
        return false;
      const to = s.wordEnd('', from);
      if (to - from > 40) return false;
      (extra.heredocs ??= []).push({
        tag: s.code.slice(from, to),
        indented: signed || open.length > 2,
      });
      s.takeTo(to + quote, Kind.Meta);
      s.value = true;
      return true;
    }
    if (extra.heredocs && s.pos > 0 && s.at(-1) === NEWLINE) {
      const { heredocs } = extra;
      extra.heredocs = undefined;
      heredocs.forEach((one) => {
        readHeredoc(s, one);
        if (s.at() === NEWLINE) s.take(1);
      });
      return true;
    }
    return false;
  };

/** A part of the file between lines that start with `open` and `close`. */
export const linesBetween =
  (open: string, close: string): Hook =>
  (s, c) => {
    if (c !== open.charCodeAt(0) || !s.sees(open)) return false;
    if (s.pos > 0 && s.at(-1) !== NEWLINE) return false;
    const at = s.find(`\n${close}`);
    s.takeTo(at < 0 ? s.end : s.lineEnd(at + 1), Kind.Comment);
    return true;
  };

/** `qw(...)`, `%w[...]`, `s/a/b/`: a word that says what the next brackets hold. */
export const bracketQuotes =
  (sign: string, words: string, twice = '', regex = ''): Hook =>
  (s, c) => {
    if (
      sign
        ? s.code[s.pos] !== sign || s.value
        : !isLetter(c) || isWord(s.at(-1)) || s.at(-1) === 46 || s.at(-1) === 36
    ) {
      return false;
    }
    const from = s.pos + sign.length;
    const to = s.wordEnd('', from);
    if (to - from > 2 || to === from) return false;
    const word = s.code.slice(from, to);
    if (!` ${words} `.includes(` ${word} `)) return false;
    const open = s.code[to];
    if (!'([{</|!~'.includes(open ?? ' ')) return false;
    let end = bracketEnd(s, to);
    if (` ${twice} `.includes(` ${word} `)) {
      // The second part: `s/a/b/`, `s{a}{b}`.
      end = bracketEnd(s, '([{<'.includes(open) ? end : end - 1);
    }
    const kind = ` ${regex} ${twice} `.includes(` ${word} `) ? Kind.Regex : Kind.String;
    if (kind === Kind.Regex) while (isLetter(s.code.charCodeAt(end))) end += 1;
    s.takeTo(end, kind);
    s.value = true;
    return true;
  };

/** The first word after `(`, as in Lisp. */
export const headWord = (keywords: string, chars: string): Hook => {
  const known = new Set(keywords.split(' '));
  return (s, c) => {
    if (s.at(-1) !== 40 || c === 40 || isDigit(c) || c === 34) return false;
    const to = s.wordEnd(chars);
    if (to === s.pos) return false;
    const word = to - s.pos < 40 ? s.code.slice(s.pos, to) : '';
    s.takeTo(to, known.has(word) ? Kind.Keyword : Kind.Function);
    return true;
  };
};

/** A sign with the word behind it, whatever the word is made of. */
export const signed =
  (sign: string, kind: Kind, chars = ''): Hook =>
  (s, c) => {
    if (c !== sign.charCodeAt(0) || !s.sees(sign)) return false;
    const n = s.at(sign.length);
    if (!isWord(n) && !chars.includes(s.code[s.pos + sign.length] ?? '\n')) return false;
    s.takeTo(s.wordEnd(chars, s.pos + sign.length), kind);
    s.value = true;
    return true;
  };

/** `name =` or `name :` at the start of a line. */
export const lineNames =
  (signs: string, chars = '', kind = Kind.Property): Hook =>
  (s, c) => {
    if (!isLetter(c) && c !== 34) return false;
    if (!s.startsLine()) return false;
    let to = s.pos;
    if (c === 34) {
      const close = s.find('"', s.pos + 1, s.lineEnd());
      if (close < 0) return false;
      to = close + 1;
    } else to = s.wordEnd(chars);
    let next = to;
    while (next < to + 40 && s.code[next] === ' ') next += 1;
    if (!signs.includes(s.code[next] ?? ' ') || s.code[next + 1] === s.code[next]) return false;
    s.takeTo(to, kind);
    return true;
  };

/** `[section]` on a line of its own, outside of a list. */
export const sections: Hook = (s, c, state) => {
  if (c === 91 || c === 93) {
    const depth = (state.extra ?? 0) as number;
    if (c === 91 && depth === 0 && s.startsLine()) {
      s.takeTo(bracketEnd(s, s.pos), Kind.Heading);
      return true;
    }
    state.extra = Math.max(0, depth + (c === 91 ? 1 : -1));
  }
  return false;
};

/** The first word of each line, as in assembly. */
export const lineWords =
  (chars: string, kind = Kind.Keyword): Hook =>
  (s, c) => {
    if (!isLetter(c) || !s.startsLine()) return false;
    const to = s.wordEnd(chars);
    if (s.code[to] === ':') return false;
    s.takeTo(to, kind);
    return true;
  };

export type { CodeState, Quote };
