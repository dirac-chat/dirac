/* eslint-disable no-param-reassign */
// Pages: HTML, XML and what is built on them, with the scripts, styles and
// templates inside, and the tags that JavaScript may hold.

import { codeState } from './codeStep';
import { findLanguage, startOf } from './registry';
import { isLetter, isSpace, Kind, NEWLINE, Scanner, Step } from './scanner';

/** Code inside the page, such as `{{ name }}`. */
export type Embed = {
  open: string;
  close: string;
  /** Without one the embed is a comment. */
  step?: () => Step;
};
export type Markup = {
  embeds?: Embed[];
  /** `{...}` in the text and for attributes is code. */
  braces?: () => Step;
  /** Svelte's `{#if ...}`. */
  braceWords?: boolean;
  /** The step for the value of an attribute that holds code. */
  attribute?: (name: string) => Step | undefined;
  /** A part of JavaScript, which goes on after the last closing tag. */
  within?: boolean;
  /** Elements hold only text and tags: no scripts and styles. */
  plain?: boolean;
};
type TextState = { depth: number; begun: boolean };
type TagState = {
  name: string;
  closing: boolean;
  attribute: string;
  /** After `=`. */
  valued: boolean;
  /** The quote around a value that is code. */
  quote: string;
  lang: string;
  text: TextState;
};

const LT = 60;
const GT = 62;
const BRACE = 123;

const EMBEDDED: Record<string, string> = { script: 'js', style: 'css' };
const SCRIPT_TYPES: Record<string, string> = {
  'application/json': 'json',
  'application/ld+json': 'json',
  importmap: 'json',
  'text/typescript': 'ts',
  'text/babel': 'jsx',
  'text/scss': 'scss',
  'text/less': 'less',
};

export const markupSteps = (markup: Markup) => {
  const { embeds = [], braces } = markup;
  const stops = new Uint8Array(128);
  stops[LT] = 1;
  stops[38] = 1;
  if (braces) stops[BRACE] = 1;
  embeds.forEach(({ open }) => {
    stops[open.charCodeAt(0)] = 1;
  });

  const readEmbed = (s: Scanner): boolean => {
    const embed = embeds.find(({ open }) => s.sees(open));
    if (!embed) return false;
    if (embed.step) {
      s.take(embed.open.length, Kind.Meta);
      s.value = false;
      s.push(embed.step(), codeState(embed.close));
    } else s.between(embed.open, embed.close, Kind.Comment);
    return true;
  };
  const readBrace = (s: Scanner): void => {
    s.take(1, Kind.Meta);
    if (markup.braceWords && '#/:@'.includes(s.code[s.pos])) {
      s.takeTo(s.wordEnd('', s.pos + 1), Kind.Keyword);
    }
    s.value = false;
    if (braces) s.push(braces(), codeState('}'));
  };

  const embedElement = (s: Scanner, { name, lang }: TagState): void => {
    const known = SCRIPT_TYPES[lang] ?? (lang.includes('/') || lang === 'module' ? '' : lang);
    const language = findLanguage(known || EMBEDDED[name]);
    if (!language) return;
    // Its end: the closing tag, in whatever case.
    const { code } = s;
    let at = s.find('</');
    while (at >= 0 && code.slice(at + 2, at + 2 + name.length).toLowerCase() !== name) {
      at = s.find('</', at + 2);
    }
    const { step, state } = startOf(language);
    s.value = false;
    s.push(step, state, at < 0 ? s.end : at);
  };

  const tag: Step = (s, frame) => {
    const state = frame.state as TagState;
    const c = s.at();
    if (state.quote) {
      s.take(1, Kind.String);
      state.quote = '';
      state.valued = false;
      return;
    }
    if (s.spaces()) return;
    if (c === GT) {
      s.take(1, Kind.Tag);
      s.pop();
      state.text.depth += state.closing ? -1 : 1;
      if (!state.closing && !markup.within && !markup.plain && EMBEDDED[state.name])
        embedElement(s, state);
      return;
    }
    if (c === 47 && s.at(1) === GT) {
      s.take(2, Kind.Tag);
      s.pop();
      return;
    }
    if (c === LT && !embeds.some(({ open }) => s.sees(open))) {
      // A tag that never ended.
      s.pop();
      return;
    }
    if (c < 128 && stops[c] === 1 && readEmbed(s)) return;
    if (c === BRACE && braces) {
      readBrace(s);
      state.valued = false;
      return;
    }
    if (c === 34 || c === 39) {
      const close = s.find(s.code[s.pos], s.pos + 1);
      const end = close < 0 ? s.end : close;
      const code = state.valued ? markup.attribute?.(state.attribute) : undefined;
      if (code) {
        state.quote = s.code[s.pos];
        s.take(1, Kind.String);
        s.value = false;
        s.push(code, codeState(), end);
        return;
      }
      if (state.attribute === 'lang' || state.attribute === 'type') {
        state.lang = s.code.slice(s.pos + 1, Math.min(end, s.pos + 40)).toLowerCase();
      }
      s.takeTo(end + 1, Kind.String);
      state.valued = false;
      return;
    }
    if (c === 61) {
      s.take(1);
      state.valued = true;
      return;
    }
    let to = s.pos;
    while (to < s.end) {
      const n = s.code.charCodeAt(to);
      if (isSpace(n) || n === GT || n === 61 || n === 34 || n === 39 || n === LT) break;
      if (n === BRACE && braces) break;
      if (n === 47 && s.code.charCodeAt(to + 1) === GT) break;
      to += 1;
    }
    if (!state.valued) state.attribute = s.code.slice(s.pos, Math.min(to, s.pos + 60));
    s.takeTo(Math.max(to, s.pos + 1), state.valued ? Kind.String : Kind.Property);
    state.valued = false;
  };

  const text: Step = (s, frame) => {
    const state = frame.state as TextState;
    if (markup.within && state.begun && state.depth <= 0) {
      s.value = true;
      s.pop();
      return;
    }
    const c = s.at();
    if (c < 128 && stops[c] === 1 && readEmbed(s)) return;
    if (c === LT) {
      const n = s.at(1);
      const closing = n === 47;
      if (n === 33 && !markup.within) {
        if (s.sees('<!--')) s.between('<!--', '-->', Kind.Comment);
        else if (s.sees('<![CDATA[')) s.between('<![CDATA[', ']]>', Kind.String);
        else s.between('<!', '>', Kind.Meta);
        return;
      }
      if (n === 63) {
        s.between('<?', '?>', Kind.Meta);
        return;
      }
      if (closing || isLetter(n) || (n === GT && markup.within)) {
        const from = s.pos + (closing ? 2 : 1);
        const to = s.wordEnd('-:.', from);
        const name = s.code.slice(from, Math.min(to, from + 40)).toLowerCase();
        s.takeTo(to, Kind.Tag);
        state.begun = true;
        const made: TagState = {
          name,
          closing,
          attribute: '',
          valued: false,
          quote: '',
          lang: '',
          text: state,
        };
        s.push(tag, made);
        return;
      }
      s.take(1);
      return;
    }
    if (c === 38) {
      // `&amp;`
      const to = s.wordEnd('#', s.pos + 1);
      if (to - s.pos < 32 && s.code[to] === ';') s.takeTo(to + 1, Kind.Constant);
      else s.takeTo(to);
      return;
    }
    if (c === BRACE && braces) {
      readBrace(s);
      return;
    }
    let to = s.pos + 1;
    while (to < s.end) {
      const n = s.code.charCodeAt(to);
      if (n < 128 && stops[n] === 1) break;
      to += 1;
    }
    s.takeTo(to);
  };
  return { text, state: (): TextState => ({ depth: 0, begun: false }) };
};

/** A page that may start with a part between `---` lines, in another language. */
export const withFrontMatter =
  (first: string, then: Step): Step =>
  (s, frame) => {
    if (s.pos === 0 && s.sees('---')) {
      const close = s.find('\n---', 3);
      const language = findLanguage(first);
      if (close > 0 && language) {
        s.takeTo(s.lineEnd(), Kind.Meta);
        const { step, state } = startOf(language);
        s.push(step, state, close + 1);
        return;
      }
    }
    if (s.sees('---') && s.pos > 0 && s.at(-1) === NEWLINE && !frame.state.closed) {
      s.takeTo(s.lineEnd(), Kind.Meta);
      frame.state.closed = true;
      return;
    }
    then(s, frame);
  };
