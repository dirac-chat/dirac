/* eslint-disable no-param-reassign, no-use-before-define, no-loop-func */
// The step for languages built like most: words, numbers, quoted texts,
// comments and signs. What differs between them is in their `Rules`.

import {
  Frame,
  isDigit,
  isLetter,
  isSpace,
  isUpper,
  isWord,
  Kind,
  NEWLINE,
  RETURN,
  SPACE,
  Scanner,
  Step,
} from './scanner';

/** Code inside a quoted text, such as `${name}`. */
export type Inset = { open: string; close: string };
export type Quote = {
  open: string;
  close?: string;
  /** Goes over lines. */
  multi?: boolean;
  /** The character that takes the next one as it is; empty for none. */
  escape?: string;
  /** A doubled closing sign stands for itself. */
  doubled?: boolean;
  insets?: Inset[];
  /** Signs that start a variable inside, as in "$name". */
  variables?: string;
  kind?: Kind;
};
export type Rules = {
  /** What starts a comment to the end of the line. */
  line?: string[];
  /** Comments with an end. */
  block?: [string, string][];
  nested?: boolean;
  quotes?: Quote[];
  /** Quoted texts that a word right before the quote changes, as in f"{name}". */
  prefixed?: { words: string; quotes: Quote[] }[];
  keywords?: string;
  types?: string;
  constants?: string;
  functions?: string;
  /** Words are the same in capitals. */
  anyCase?: boolean;
  /** Characters of words beyond letters, digits and `_`. */
  wordStart?: string;
  wordPart?: string;
  /** What a capitalized word is. */
  caps?: Kind;
  /** A word in capitals only is a constant. */
  constantCaps?: boolean;
  /** Signs that, right before a word, color it with it. */
  sigils?: Record<string, Kind>;
  /** `#word` at the start of a line speaks to the compiler. */
  directives?: boolean;
  /** `/.../` where a value may stand. */
  regex?: boolean;
  /** Words before `(` are no functions. */
  noCalls?: boolean;
  /** `word!` is a macro. */
  macros?: boolean;
  /** `:` after a word at the start of a line makes it a name, as in YAML or a label. */
  labels?: Kind;
  /** Reads what the rules cannot say. True when it read, opened or closed something. */
  hook?: (s: Scanner, c: number, state: CodeState) => boolean;
};

export type CodeState = {
  /** What closes the frame, for code inside a quoted text or a tag. */
  close?: string;
  /** How many brackets of the closing kind are open. */
  depth: number;
  /** What the next word is, after `class` or `function`. */
  next: Kind;
  /** For the hook of a language. */
  extra?: any;
};
export const codeState = (close?: string, extra?: any): CodeState => ({
  close,
  depth: 0,
  next: Kind.Plain,
  extra,
});

const TYPE_FOLLOWS = new Set(
  'class struct interface enum trait type union protocol extension record object impl extends implements new instanceof namespace module typedef newtype data contract mixin actor message service'.split(
    ' '
  )
);
const FUNCTION_FOLLOWS = new Set(
  'function func fn def fun sub proc procedure defp defmacro defn method macro rpc task let_fun'.split(
    ' '
  )
);

/** Rules made ready: what may start at each character, and the words by kind. */
type Ready = {
  starts: (Entry[] | undefined)[];
  words: Map<string, Kind>;
  longest: number;
};
type Entry = { text: string; read: (s: Scanner, state: CodeState) => boolean };

/** Characters at which a quoted text needs a look. */
const stops = new WeakMap<Quote, Uint8Array>();
const stopsOf = (quote: Quote): Uint8Array => {
  let table = stops.get(quote);
  if (!table) {
    const made = new Uint8Array(128);
    const add = (text: string | undefined) => {
      if (text) made[text.charCodeAt(0)] = 1;
    };
    add(quote.close ?? quote.open);
    add(quote.escape ?? '\\');
    quote.insets?.forEach(({ open }) => add(open));
    Array.from(quote.variables ?? '').forEach(add);
    if (!quote.multi) made[NEWLINE] = 1;
    stops.set(quote, made);
    table = made;
  }
  return table;
};

/** Reads a quoted text whose insets and variables have colors of their own. */
const quoteStep =
  (inner: Step, makeState: () => any): Step =>
  (s, frame) => {
    const quote = frame.state as Quote;
    const table = stopsOf(quote);
    const kind = quote.kind ?? Kind.String;
    const close = quote.close ?? quote.open;
    const escape = quote.escape ?? '\\';
    const { code, end } = s;
    let to = s.pos;
    while (to < end) {
      const c = code.charCodeAt(to);
      if (c >= 128 || table[c] === 0) to += 1;
      else if (
        escape !== '' &&
        c === escape.charCodeAt(0) &&
        !quote.insets?.some((i) => i.open[0] === escape && code.startsWith(i.open, to))
      ) {
        to += 2;
      } else if (code.startsWith(close, to)) {
        if (quote.doubled && code.startsWith(close, to + close.length)) to += 2 * close.length;
        else {
          s.takeTo(to + close.length, kind);
          s.value = true;
          s.pop();
          return;
        }
      } else if (c === NEWLINE && !quote.multi) {
        s.takeTo(to, kind);
        s.pop();
        return;
      } else {
        const inset = quote.insets?.find((i) => code.startsWith(i.open, to));
        // `{{` is a brace of the text.
        if (inset && inset.open === '{' && code[to + 1] === '{') {
          to += 2;
        } else if (inset) {
          s.takeTo(to, kind);
          s.take(inset.open.length, Kind.Meta);
          s.value = false;
          s.push(inner, { ...makeState(), close: inset.close });
          return;
        } else if (quote.variables?.includes(code[to]) && isLetter(code.charCodeAt(to + 1))) {
          s.takeTo(to, kind);
          s.takeTo(s.wordEnd('', to + 1), Kind.Variable);
          return;
        } else to += 1;
      }
    }
    s.takeTo(end, kind);
  };

const numberEnd = (s: Scanner): number => {
  const { code, end } = s;
  const hex = code[s.pos] === '0' && 'xX'.includes(code[s.pos + 1] ?? ' ');
  let to = s.pos + 1;
  while (to < end) {
    const c = code.charCodeAt(to);
    if (isWord(c) && c < 128) to += 1;
    else if (c === 46 && isDigit(code.charCodeAt(to + 1))) to += 1;
    else if (
      (c === 43 || c === 45) &&
      !hex &&
      'eE'.includes(code[to - 1]) &&
      isDigit(code.charCodeAt(to + 1))
    )
      to += 1;
    else if (
      c === 39 &&
      isWord(code.charCodeAt(to + 1)) &&
      isDigit(code.charCodeAt(to - 1)) &&
      isDigit(code.charCodeAt(to + 3))
    )
      to += 1;
    else break;
  }
  return to;
};

/** Reads `/.../` with its flags, if it ends on its line. */
export const readRegex = (s: Scanner): boolean => {
  const { code, end } = s;
  const eol = s.lineEnd();
  // Without another slash on the line there is none; each is looked for once.
  if (s.find('/', s.pos + 1, eol) < 0) return false;
  let to = s.pos + 1;
  let inClass = false;
  while (to < eol) {
    const c = code[to];
    if (c === '\\') to += 1;
    else if (c === '[') inClass = true;
    else if (c === ']') inClass = false;
    else if (c === '/' && !inClass) {
      to += 1;
      while (to < end && isWord(code.charCodeAt(to))) to += 1;
      s.takeTo(to, Kind.Regex);
      s.value = true;
      return true;
    }
    to += 1;
  }
  // A class that never ends: the line is taken as it was read.
  s.takeTo(eol, Kind.Regex);
  return true;
};

const prepare = (rules: Rules, inQuote: Step): Ready => {
  const starts: Ready['starts'] = [];
  const add = (text: string, read: Entry['read']) => {
    const c = text.charCodeAt(0);
    (starts[c] ??= []).push({ text, read });
  };
  rules.line?.forEach((open) =>
    add(open, (s) => {
      s.takeTo(s.lineEnd(), Kind.Comment);
      return true;
    })
  );
  rules.block?.forEach(([open, close]) =>
    add(open, (s) => {
      s.between(open, close, Kind.Comment, rules.nested);
      return true;
    })
  );
  rules.quotes?.forEach((quote) =>
    add(quote.open, (s) => {
      readQuote(s, quote, inQuote);
      return true;
    })
  );
  // The longest first: `"""` before `"`, `/**` before `/*`.
  starts.forEach((entries) => entries?.sort((a, b) => b.text.length - a.text.length));
  const words = new Map<string, Kind>();
  const learn = (list: string | undefined, kind: Kind) =>
    list?.split(' ').forEach((word) => words.set(rules.anyCase ? word.toLowerCase() : word, kind));
  learn(rules.functions, Kind.Function);
  learn(rules.types, Kind.Type);
  learn(rules.constants, Kind.Constant);
  learn(rules.keywords, Kind.Keyword);
  let longest = 0;
  words.forEach((_, word) => {
    longest = Math.max(longest, word.length);
  });
  return { starts, words, longest };
};

/** Reads a quoted text, in a frame of its own when something in it has other colors. */
export const readQuote = (s: Scanner, quote: Quote, inQuote: Step): void => {
  const close = quote.close ?? quote.open;
  if (quote.insets || quote.variables || quote.doubled || (quote.escape ?? '\\').length > 1) {
    s.take(quote.open.length, quote.kind ?? Kind.String);
    s.push(inQuote, quote);
  } else {
    const escape = quote.escape === '' ? -1 : (quote.escape ?? '\\').charCodeAt(0);
    s.quoted(quote.open.length, close, quote.multi ?? false, escape, quote.kind);
  }
};

const isAllCaps = (word: string): boolean => {
  if (word.length < 2) return false;
  for (let i = 0; i < word.length; i += 1) {
    const c = word.charCodeAt(i);
    if (c >= 97 && c <= 122) return false;
  }
  return true;
};

export const codeStep = (rules: Rules): Step => {
  let ready: Ready | undefined;
  const { wordStart = '', wordPart = '', sigils } = rules;
  const prefixes = new Map<string, Quote[]>();
  rules.prefixed?.forEach(({ words, quotes }) =>
    words.split(' ').forEach((word) => prefixes.set(word, quotes))
  );
  // eslint-disable-next-line @typescript-eslint/no-use-before-define
  const inQuote = quoteStep((s, frame) => step(s, frame), codeState);

  const readWord = (s: Scanner, state: CodeState, words: Ready['words'], longest: number) => {
    const { code, pos } = s;
    const to = s.wordEnd(wordPart);
    const { next } = state;
    const member = code[pos - 1] === '.' && code[pos - 2] !== '.';
    state.next = Kind.Plain;
    const after = code.charCodeAt(to);
    const length = to - pos;
    if (length <= Math.max(longest, 60)) {
      const word = code.slice(pos, to);
      const quotes = prefixes.size > 0 ? prefixes.get(word) : undefined;
      const quote = quotes?.find(({ open }) => code.startsWith(open, to));
      if (quote) {
        s.takeTo(to, Kind.String);
        readQuote(s, quote, inQuote);
        return;
      }
      const known = member ? undefined : words.get(rules.anyCase ? word.toLowerCase() : word);
      if (known !== undefined && !(known !== Kind.Keyword && next !== Kind.Plain)) {
        s.takeTo(to, known);
        s.value = known !== Kind.Keyword;
        if (known === Kind.Keyword) {
          const plain = rules.anyCase ? word.toLowerCase() : word;
          if (TYPE_FOLLOWS.has(plain)) state.next = Kind.Type;
          else if (FUNCTION_FOLLOWS.has(plain)) state.next = Kind.Function;
          // `pub(crate) fn`, `static class`: what it names comes after.
          else state.next = next;
        }
        return;
      }
      s.value = true;
      if (next !== Kind.Plain) {
        s.takeTo(to, next);
        return;
      }
      if (isUpper(code.charCodeAt(pos))) {
        if (rules.constantCaps && isAllCaps(word) && after !== 40) {
          s.takeTo(to, Kind.Constant);
          return;
        }
        if (rules.caps && !(member && after === 40)) {
          s.takeTo(to, rules.caps);
          return;
        }
      }
    }
    s.value = true;
    if (!rules.noCalls && after === 40) s.takeTo(to, Kind.Function);
    else if (rules.macros && after === 33 && code[to + 1] !== '=') s.takeTo(to + 1, Kind.Function);
    else if (rules.labels && after === 58 && code[to + 1] !== ':' && s.startsLine()) {
      s.takeTo(to, rules.labels);
    } else s.takeTo(to);
  };

  const step: Step = (s: Scanner, frame: Frame) => {
    const state = frame.state as CodeState;
    if (s.spaces()) return;
    ready ??= prepare(rules, inQuote);
    const c = s.at();
    if (rules.hook?.(s, c, state)) return;
    const entries = c < 128 ? ready.starts[c] : undefined;
    if (entries) {
      const entry = entries.find(({ text }) => text.length === 1 || s.sees(text));
      if (entry?.read(s, state)) return;
    }
    if (isLetter(c) || (wordStart !== '' && wordStart.includes(s.code[s.pos]))) {
      readWord(s, state, ready.words, ready.longest);
      return;
    }
    if (isDigit(c) || (c === 46 && isDigit(s.at(1)) && !s.value)) {
      s.takeTo(numberEnd(s), Kind.Number);
      s.value = true;
      return;
    }
    const sign = s.code[s.pos];
    if (sigils && sigils[sign] !== undefined && isLetter(s.at(1))) {
      s.takeTo(s.wordEnd(wordPart, s.pos + 1), sigils[sign]);
      s.value = true;
      return;
    }
    if (c === 35 && rules.directives && s.startsLine()) {
      let to = s.pos + 1;
      while (to < s.end && (s.code.charCodeAt(to) === SPACE || s.code.charCodeAt(to) === 9))
        to += 1;
      to = s.wordEnd('', to);
      const word = s.code.slice(Math.max(s.pos, to - 7), to);
      s.takeTo(to, Kind.Meta);
      if (word.endsWith('include') || word.endsWith('import')) {
        s.spaces(false);
        if (s.at() === 60) {
          const close = s.find('>', s.pos, s.lineEnd());
          if (close >= 0) s.takeTo(close + 1, Kind.String);
        }
      }
      return;
    }
    if (c === 47 && rules.regex && !s.value && s.at(1) !== SPACE && readRegex(s)) return;
    if (state.close !== undefined) {
      if (s.sees(state.close)) {
        if (state.depth === 0) {
          s.take(state.close.length, Kind.Meta);
          s.pop();
          return;
        }
        state.depth -= 1;
      } else if ((state.close === '}' && c === 123) || (state.close === ')' && c === 40)) {
        state.depth += 1;
      }
    }
    // `)`, `]` and `}` end a value; `{`, `;` and the like do not name anything.
    s.value = c === 41 || c === 93 || c === 125;
    if (c !== 60 && c !== 42 && c !== 38) state.next = Kind.Plain;
    s.take(1);
  };
  return step;
};

/** The end of a line whose break is left out, also before a carriage return. */
export const trimmedEnd = (s: Scanner, from: number, to: number): number =>
  to > from && s.code.charCodeAt(to - 1) === RETURN ? to - 1 : to;

/** A text to come after the line, as in `<<EOF`. */
export type Heredoc = { tag: string; indented: boolean };
/** Reads the lines up to the one that is the tag alone. */
export const readHeredoc = (s: Scanner, { tag, indented }: Heredoc): void => {
  let from = s.pos;
  while (from < s.end) {
    const eol = s.lineEnd(from);
    let at = from;
    if (indented) while (at < eol && isSpace(s.code.charCodeAt(at))) at += 1;
    if (trimmedEnd(s, at, eol) - at === tag.length && s.code.startsWith(tag, at)) {
      s.takeTo(at, Kind.String);
      s.takeTo(at + tag.length, Kind.Meta);
      return;
    }
    from = eol + 1;
  }
  s.takeTo(s.end, Kind.String);
};
