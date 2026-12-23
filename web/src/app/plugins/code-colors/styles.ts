// CSS and the languages built on it.

import { isDigit, isLetter, isWord, Kind, NEWLINE, Step } from './scanner';

type Part = 'start' | 'selector' | 'value';
type StyleState = { part: Part };
export const styleState = (): StyleState => ({ part: 'start' });

/** In Less, anything else that starts with `@` is a variable. */
const AT_RULES = new Set(
  '@media @import @supports @keyframes @-webkit-keyframes @font-face @charset @namespace @page @layer @container @property @plugin @counter-style @scope @starting-style'.split(
    ' '
  )
);

export const styleStep =
  ({ lineComments = false, indented = false, variables = false } = {}): Step =>
  (s, frame) => {
    const state = frame.state as StyleState;
    const { code } = s;
    const c = s.at();
    if (indented && c === NEWLINE) state.part = 'start';
    if (s.spaces(!indented)) return;
    if (c === NEWLINE) {
      s.take(1);
      return;
    }
    if (c === 47) {
      if (s.at(1) === 42) {
        s.between('/*', '*/', Kind.Comment);
        return;
      }
      if (lineComments && s.at(1) === 47) {
        s.takeTo(s.lineEnd(), Kind.Comment);
        return;
      }
    }
    if (c === 59 || c === 123 || c === 125) {
      s.take(1);
      state.part = 'start';
      return;
    }
    if (c === 34 || c === 39) {
      s.quoted(1, code[s.pos], false);
      return;
    }
    // `#{$name}`
    if (c === 35 && s.at(1) === 123) {
      const close = s.find('}', s.pos, s.lineEnd());
      s.takeTo(close < 0 ? s.pos + 2 : close + 1, Kind.Variable);
      return;
    }
    const word = s.wordEnd('-', s.pos + 1);
    if (state.part === 'start') {
      if (c === 64) {
        const variable =
          code[word] === ':' ||
          (variables && !AT_RULES.has(code.slice(s.pos, Math.min(word, s.pos + 30))));
        s.takeTo(word, variable ? Kind.Variable : Kind.Keyword);
        state.part = 'value';
        return;
      }
      if (c === 36) {
        s.takeTo(word, Kind.Variable);
        state.part = 'value';
        return;
      }
      // What the statement ends with tells a selector from a declaration.
      let to = s.pos;
      let colon = false;
      while (to < s.end) {
        const n = code[to];
        if (n === ';' || n === '}' || (indented && n === '\n')) break;
        if (n === '{' && code[to - 1] !== '#') break;
        if (n === '{') to = Math.max(to, s.find('}', to, s.end));
        if (n === ':' && ' \n'.includes(code[to + 1] ?? ' ')) colon = true;
        to += 1;
      }
      state.part =
        code[to] === '{' || (indented ? !colon : to >= s.end && !colon) ? 'selector' : 'value';
      if (state.part === 'value') {
        s.takeTo(Math.max(word, s.pos + 1), isWord(c) || c === 45 ? Kind.Property : Kind.Plain);
      }
      return;
    }
    if (state.part === 'selector') {
      if ((c === 46 || c === 35) && word > s.pos + 1) s.takeTo(word, Kind.Type);
      else if (c === 58) s.takeTo(s.wordEnd('-:', s.pos + 1), Kind.Keyword);
      else if (c === 91) {
        // `[type="button"]`
        s.takeTo(word, Kind.Property);
      } else if (isLetter(c) || c === 38 || c === 42 || c === 45) s.takeTo(word, Kind.Tag);
      else if (isDigit(c)) s.takeTo(word, Kind.Number);
      else s.take(1);
      return;
    }
    if (isDigit(c) || ((c === 46 || c === 45) && isDigit(s.at(1)))) {
      let to = s.pos + 1;
      while (to < s.end && (isWord(code.charCodeAt(to)) || code[to] === '.' || code[to] === '%'))
        to += 1;
      s.takeTo(to, Kind.Number);
    } else if (c === 35) s.takeTo(word, Kind.Constant);
    else if (c === 36 || c === 64 || (c === 45 && s.at(1) === 45)) s.takeTo(word, Kind.Variable);
    else if (c === 33) s.takeTo(word, Kind.Keyword);
    else if (isLetter(c) || c === 45) {
      const call = code[word] === '(';
      const size = word - s.pos;
      if (
        size < 5 &&
        ['when', 'and', 'not', 'only', 'or', 'if', 'from', 'to'].includes(code.slice(s.pos, word))
      ) {
        s.takeTo(word, Kind.Keyword);
        return;
      }
      const url = call && word - s.pos === 3 && s.sees('url');
      s.takeTo(word, call ? Kind.Function : Kind.Plain);
      if (url && s.at(1) !== 34 && s.at(1) !== 39) {
        const close = s.find(')', s.pos, s.lineEnd());
        s.take(1);
        if (close >= 0) s.takeTo(close, Kind.String);
      }
    } else s.take(1);
  };
