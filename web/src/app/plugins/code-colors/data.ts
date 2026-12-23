/* eslint-disable no-param-reassign */
// Settings, data and text by lines: YAML, INI, Markdown, patches, logs.

import { codeState } from './codeStep';
import { findLanguage, startOf } from './registry';
import {
  isDigit,
  isLetter,
  isSpace,
  isUpper,
  isWord,
  Kind,
  NEWLINE,
  Scanner,
  SPACE,
  Step,
} from './scanner';

const CONSTANTS = new Set('true false null yes no on off none nil ~'.split(' '));

/** What a value without quotes is, by its look. */
const plainValue = (s: Scanner, from: number, to: number, otherwise: Kind): Kind => {
  if (to - from <= 5 && CONSTANTS.has(s.code.slice(from, to).toLowerCase())) return Kind.Constant;
  const c = s.code.charCodeAt(from);
  if (!isDigit(c) && !((c === 45 || c === 43 || c === 46) && isDigit(s.code.charCodeAt(from + 1))))
    return otherwise;
  for (let at = from + 1; at < Math.min(to, from + 40); at += 1) {
    if (!isDigit(s.code.charCodeAt(at)) && !'._-+:eETZxabcdfABCDF'.includes(s.code[at]))
      return otherwise;
  }
  return Kind.Number;
};

const trimBack = (s: Scanner, from: number, to: number): number => {
  let end = to;
  while (end > from && isSpace(s.code.charCodeAt(end - 1))) end -= 1;
  return end;
};

type YamlState = { fresh: boolean; indent: number; block: number };
export const yamlState = (): YamlState => ({ fresh: true, indent: 0, block: -1 });

export const yamlStep: Step = (s, frame) => {
  const state = frame.state as YamlState;
  const { code } = s;
  if (s.pos === 0 || s.at(-1) === NEWLINE) {
    const eol = s.lineEnd();
    let to = s.pos;
    while (to < eol && code.charCodeAt(to) === SPACE) to += 1;
    const indent = to - s.pos;
    if (state.block >= 0) {
      if (indent > state.block || to === eol || code[to] === '\r') {
        s.takeTo(eol + 1, Kind.String);
        return;
      }
      state.block = -1;
    }
    state.indent = indent;
    state.fresh = true;
    if (indent > 0) {
      s.takeTo(to);
      return;
    }
    if (s.sees('---') || s.sees('...')) {
      s.take(3, Kind.Meta);
      return;
    }
    if (s.at() === 37) {
      s.takeTo(eol, Kind.Meta);
      return;
    }
  }
  if (s.at() === NEWLINE) {
    s.take(1);
    return;
  }
  if (s.spaces(false)) return;
  const c = s.at();
  const n = s.at(1);
  if (c === 35 && (s.pos === 0 || isSpace(s.at(-1)))) {
    s.takeTo(s.lineEnd(), Kind.Comment);
    return;
  }
  if ('[]{},'.includes(code[s.pos])) {
    s.take(1);
    state.fresh = true;
    return;
  }
  if ((c === 45 || c === 63) && (isSpace(n) || Number.isNaN(n))) {
    s.take(1);
    state.indent += 1;
    return;
  }
  if (c === 38 || c === 42) {
    s.takeTo(s.wordEnd('-.', s.pos + 1), Kind.Variable);
    return;
  }
  if (c === 33) {
    s.takeTo(s.wordEnd('-.!:/', s.pos + 1), Kind.Type);
    return;
  }
  if (c === 124 || c === 62) {
    s.takeTo(s.wordEnd('-+', s.pos + 1), Kind.Meta);
    state.block = Math.max(0, state.indent - 1);
    if (state.indent === 0) state.block = 0;
    return;
  }
  const eol = s.lineEnd();
  const quoted = c === 34 || c === 39;
  if (quoted) {
    const before = s.pos;
    let to = before + 1;
    while (to < s.end && code[to] !== code[before]) to += code[to] === '\\' && c === 34 ? 2 : 1;
    to += 1;
    const key = code[to] === ':';
    s.takeTo(to, key ? Kind.Property : Kind.String);
    if (key) s.take(1);
    return;
  }
  const from = s.pos;
  let to = from;
  let key = false;
  while (to < eol) {
    const at = code[to];
    if (at === ':' && (to + 1 >= eol || isSpace(code.charCodeAt(to + 1)))) {
      key = true;
      break;
    }
    if (at === '#' && isSpace(code.charCodeAt(to - 1))) break;
    if (at === ',' || at === ']' || at === '}') break;
    to += 1;
  }
  if (key) {
    s.takeTo(to, Kind.Property);
    s.take(1);
    return;
  }
  const end = Math.max(trimBack(s, from, to), from + 1);
  s.takeTo(end, plainValue(s, from, end, Kind.String));
};

/** `name = value` by lines, under `[section]` lines. */
export const settingsStep =
  (signs = '=:', comments = '#;', words = false): Step =>
  (s) => {
    const { code } = s;
    if (s.spaces()) return;
    const eol = s.lineEnd();
    const c = code[s.pos];
    if (comments.includes(c)) {
      s.takeTo(eol, Kind.Comment);
      return;
    }
    if (c === '[') {
      const close = s.find(']', s.pos, eol);
      s.takeTo(close < 0 ? eol : close + 1, Kind.Heading);
      return;
    }
    let to = s.pos;
    while (to < eol && !signs.includes(code[to]))
      to += words && isSpace(code.charCodeAt(to)) ? eol : 1;
    if (words) {
      to = s.pos;
      while (to < eol && !isSpace(code.charCodeAt(to)) && !signs.includes(code[to])) to += 1;
    }
    if (to >= eol) {
      s.takeTo(eol, words ? Kind.Property : Kind.Plain);
      return;
    }
    s.takeTo(trimBack(s, s.pos, to), s.sees('export ') ? Kind.Plain : Kind.Property);
    s.takeTo(to);
    if (signs.includes(code[s.pos])) s.take(1);
    s.spaces(false);
    if (s.pos >= eol) return;
    // The value, and a comment behind it.
    let end = s.pos;
    const quote = code[s.pos];
    if (quote === '"' || quote === "'") {
      s.quoted(1, quote, signs === '=');
      return;
    }
    while (end < eol && !(comments.includes(code[end]) && isSpace(code.charCodeAt(end - 1))))
      end += 1;
    const last = trimBack(s, s.pos, end);
    s.takeTo(last, plainValue(s, s.pos, last, Kind.String));
  };

/** A patch: what it takes away and what it adds. */
export const diffStep: Step = (s, frame) => {
  const state = frame.state as { header?: boolean };
  const eol = s.lineEnd() + 1;
  const { code, pos } = s;
  let kind = Kind.Plain;
  const c = code[pos];
  if (s.sees('--- ') && code.startsWith('+++ ', eol)) {
    kind = Kind.Heading;
    state.header = true;
  } else if (state.header) {
    kind = Kind.Heading;
    state.header = false;
  } else if (c === '+' || c === '>') kind = Kind.Inserted;
  else if (c === '-' || (c === '<' && code[pos + 1] === ' ')) kind = Kind.Deleted;
  else if (c === '!') kind = Kind.Constant;
  else if (s.sees('@@') || (isDigit(s.at()) && s.find('c', pos, eol) >= 0)) kind = Kind.Meta;
  else if (isLetter(s.at())) kind = Kind.Comment;
  s.takeTo(eol, kind);
};

type MarkdownState = { fence: string; closed?: boolean };
export const markdownState = (): MarkdownState => ({ fence: '' });

const TEXT_STOPS = new Set('`]<\n');

const readFence = (s: Scanner, state: MarkdownState): void => {
  const { code } = s;
  const sign = code[s.pos];
  let to = s.pos;
  while (to < s.end && code[to] === sign) to += 1;
  const fence = code.slice(s.pos, Math.min(to, s.pos + 12));
  const eol = s.lineEnd();
  const info = code.slice(to, Math.min(eol, to + 60)).trim();
  s.takeTo(eol + 1, Kind.Meta);
  // The lines until the fence comes again.
  let end = s.pos;
  while (end < s.end) {
    const next = s.lineEnd(end);
    let at = end;
    while (at < next && isSpace(code.charCodeAt(at))) at += 1;
    if (code.startsWith(fence, at)) break;
    end = next + 1;
  }
  state.fence = fence;
  const language = findLanguage(
    info
      .split(/[\s{,}]+/)
      .find((word) => word !== '')
      ?.replace(/^\./, '') ?? ''
  );
  if (end <= s.pos) return;
  if (!language) {
    s.takeTo(end);
    return;
  }
  const made = startOf(language);
  s.value = false;
  s.push(made.step, made.state, end);
};

export const markdownStep: Step = (s, frame) => {
  const state = frame.state as MarkdownState;
  const { code } = s;
  if (s.startsLine()) {
    if (s.spaces()) return;
    const c = code[s.pos];
    const eol = s.lineEnd();
    if (state.fence && s.sees(state.fence)) {
      state.fence = '';
      s.takeTo(eol, Kind.Meta);
      return;
    }
    if (s.sees('```') || s.sees('~~~')) {
      readFence(s, state);
      return;
    }
    if (c === '#') {
      let to = s.pos;
      while (code[to] === '#') to += 1;
      s.takeTo(to - s.pos < 7 && isSpace(code.charCodeAt(to)) ? eol : to, Kind.Heading);
      return;
    }
    if (c === '>') {
      s.take(1, Kind.Comment);
      s.spaces(false);
      return;
    }
    if (s.sees('---') || s.sees('===') || s.sees('***')) {
      s.takeTo(eol, Kind.Meta);
      return;
    }
    if ('-*+'.includes(c) && isSpace(s.at(1))) {
      s.take(2, Kind.Keyword);
      return;
    }
    if (isDigit(s.at())) {
      const to = s.wordEnd();
      if (to - s.pos < 10 && '.)'.includes(code[to] ?? ' ') && isSpace(code.charCodeAt(to + 1))) {
        s.takeTo(to + 1, Kind.Keyword);
        return;
      }
    }
  }
  const eol = s.lineEnd();
  const c = code[s.pos];
  if (c === '`') {
    const ticks = s.sees('``') ? '``' : '`';
    const close = s.find(ticks, s.pos + ticks.length, eol);
    if (close >= 0) {
      s.takeTo(close + ticks.length, Kind.String);
      return;
    }
  } else if (c === ']' && code[s.pos + 1] === '(') {
    const close = s.find(')', s.pos, eol);
    if (close >= 0) {
      s.take(2);
      s.takeTo(close, Kind.String);
      return;
    }
  } else if (c === '<' && (isLetter(s.at(1)) || s.at(1) === 47 || s.at(1) === 33)) {
    const comment = s.sees('<!--');
    if (comment) {
      s.between('<!--', '-->', Kind.Comment);
      return;
    }
    const close = s.find('>', s.pos, eol);
    if (close >= 0) {
      s.takeTo(close + 1, Kind.Tag);
      return;
    }
  }
  let to = s.pos + 1;
  if (c !== '\n') while (to < s.end && !TEXT_STOPS.has(code[to])) to += 1;
  s.takeTo(to);
};

const LEVELS: Record<string, Kind> = {
  error: Kind.Deleted,
  err: Kind.Deleted,
  fatal: Kind.Deleted,
  critical: Kind.Deleted,
  panic: Kind.Deleted,
  failed: Kind.Deleted,
  exception: Kind.Deleted,
  warn: Kind.Regex,
  warning: Kind.Regex,
  info: Kind.Keyword,
  notice: Kind.Keyword,
  debug: Kind.Comment,
  trace: Kind.Comment,
  verbose: Kind.Comment,
};

/** Lines of a log: times, levels, numbers and quoted texts. */
export const logStep: Step = (s) => {
  if (s.spaces()) return;
  const c = s.at();
  if (isDigit(c)) {
    let to = s.pos;
    while (to < s.end && (isWord(s.code.charCodeAt(to)) || '.:-+/'.includes(s.code[to]))) to += 1;
    s.takeTo(to, Kind.Number);
  } else if (isLetter(c)) {
    const to = s.wordEnd();
    const word = to - s.pos < 10 ? s.code.slice(s.pos, to) : '';
    const level = LEVELS[word.toLowerCase()];
    // `info` in a sentence is a word like any other.
    s.takeTo(to, level !== undefined && isUpper(c) ? level : Kind.Plain);
  } else if (c === 34) s.quoted(1, '"', false);
  else s.take(1);
};

const METHODS = new Set('GET POST PUT PATCH DELETE HEAD OPTIONS TRACE CONNECT'.split(' '));

/** A request or an answer, with its headers. */
export const httpStep: Step = (s, frame) => {
  const state = frame.state as { body?: boolean };
  const { code } = s;
  if (s.at() === NEWLINE) {
    const blank = s.pos === 0 || s.at(-1) === NEWLINE || (s.at(-1) === 13 && s.at(-2) === NEWLINE);
    s.take(1);
    if (blank && s.pos > 1) state.body = true;
    return;
  }
  if (s.spaces(false)) return;
  const eol = s.lineEnd();
  const language = state.body && findLanguage(code[s.pos] === '<' ? 'html' : 'json');
  if (language) {
    const made = startOf(language);
    s.push(made.step, made.state ?? codeState());
    return;
  }
  const word = s.wordEnd('-');
  if (s.sees('HTTP/')) {
    s.take(8, Kind.Keyword);
    s.takeTo(eol, Kind.Number);
  } else if (word - s.pos < 9 && METHODS.has(code.slice(s.pos, word))) {
    s.takeTo(word, Kind.Keyword);
    s.takeTo(eol, Kind.String);
  } else if (code[word] === ':') {
    s.takeTo(word, Kind.Property);
    s.takeTo(eol);
  } else s.takeTo(Math.max(eol, s.pos + 1));
};
