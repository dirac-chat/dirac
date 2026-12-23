import { InlineMDRule } from './type';

const URL_NEG_LB = '(?<!(?:https?|ftp|mailto|magnet):\\/\\/\\S*)';
const ESC_NEG_LB = '(?<!\\\\)';

// A row of a mark that stands alone is text: a line to be filled in, a line of stars.
const rowStart = (mark: string) => `(?<!(?<!\\\\)[${mark}])`;
const inside = (mark: string) => `((?:[${mark}]+[^${mark}\\s]|[^${mark}]).*?)`;
// Anything, and what stands between two of the mark as one, so that one alone does not end there.
const withPairs = (mark: string) => {
  const pair = `(?:\\${mark}){2}[^${mark}]+(?:\\${mark}){2}`;
  return `((?:${pair}|(?!${pair}).)+?)`;
};

const BOLD_MD_1 = '**';
const BOLD_PREFIX_1 = `${ESC_NEG_LB}\\*{2}`;
const BOLD_NEG_LA_1 = '(?!\\*)';
const BOLD_REG_1 = new RegExp(
  `${URL_NEG_LB}${rowStart('*')}${BOLD_PREFIX_1}${inside('*')}${BOLD_PREFIX_1}${BOLD_NEG_LA_1}`
);
export const BoldRule: InlineMDRule = {
  match: (text) => text.match(BOLD_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return `<strong data-md="${BOLD_MD_1}">${parse(g1)}</strong>`;
  },
};

// A star with a space beside it multiplies, or begins a line; two of them are bold.
const ITALIC_MD_1 = '*';
const ITALIC_REG_1 = new RegExp(
  `${URL_NEG_LB}${ESC_NEG_LB}\\*(?![\\s*])${withPairs('*')}(?<![\\s\\\\])\\*(?!\\*)`
);
export const ItalicRule1: InlineMDRule = {
  match: (text) => text.match(ITALIC_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return `<i data-md="${ITALIC_MD_1}">${parse(g1)}</i>`;
  },
};

// Underscores within a word are part of it, as in a file's name.
const NOT_AFTER_WORD = '(?<![\\p{L}\\p{N}])';
const NOT_BEFORE_WORD = '(?![\\p{L}\\p{N}])';

const ITALIC_MD_2 = '_';
const ITALIC_REG_2 = new RegExp(
  `${URL_NEG_LB}${NOT_AFTER_WORD}${ESC_NEG_LB}_(?![\\s_])((?:_{2}[^_]+_{2}|(?!_{2}[^_]+_{2}).)+?)(?<![\\s\\\\])_(?!_)${NOT_BEFORE_WORD}`,
  'u'
);
export const ItalicRule2: InlineMDRule = {
  match: (text) => text.match(ITALIC_REG_2),
  html: (parse, match) => {
    const [, g1] = match;
    return `<i data-md="${ITALIC_MD_2}">${parse(g1)}</i>`;
  },
};

const UNDERLINE_MD_1 = '__';
const UNDERLINE_PREFIX_1 = `${ESC_NEG_LB}_{2}`;
const UNDERLINE_NEG_LA_1 = '(?!_)';
const UNDERLINE_REG_1 = new RegExp(
  `${URL_NEG_LB}${NOT_AFTER_WORD}${rowStart('_')}${UNDERLINE_PREFIX_1}${inside(
    '_'
  )}${UNDERLINE_PREFIX_1}${UNDERLINE_NEG_LA_1}${NOT_BEFORE_WORD}`,
  'u'
);
export const UnderlineRule: InlineMDRule = {
  match: (text) => text.match(UNDERLINE_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return `<u data-md="${UNDERLINE_MD_1}">${parse(g1)}</u>`;
  },
};

const STRIKE_MD_1 = '~~';
const STRIKE_PREFIX_1 = `${ESC_NEG_LB}~{2}`;
const STRIKE_NEG_LA_1 = '(?!~)';
const STRIKE_REG_1 = new RegExp(
  `${URL_NEG_LB}${rowStart('~')}${STRIKE_PREFIX_1}${inside(
    '~'
  )}${STRIKE_PREFIX_1}${STRIKE_NEG_LA_1}`
);
export const StrikeRule: InlineMDRule = {
  match: (text) => text.match(STRIKE_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return `<s data-md="${STRIKE_MD_1}">${parse(g1)}</s>`;
  },
};

// Code ends at as many backticks as it starts with, so that it can hold fewer.
const CODE_REG_1 = new RegExp(`${URL_NEG_LB}(?<![\\\\\`])(\`+)(?!\`)(.+?)(?<!\`)\\1(?!\`)`);
export const CodeRule: InlineMDRule = {
  match: (text) => text.match(CODE_REG_1),
  html: (parse, match) => {
    const [, marks, g2] = match;
    return `<code data-md="${marks}">${g2}</code>`;
  },
};

const SPOILER_MD_1 = '||';
const SPOILER_PREFIX_1 = `${ESC_NEG_LB}\\|{2}`;
const SPOILER_NEG_LA_1 = '(?!\\|)';
const SPOILER_REG_1 = new RegExp(
  `${URL_NEG_LB}${rowStart('|')}${SPOILER_PREFIX_1}${inside(
    '|'
  )}${SPOILER_PREFIX_1}${SPOILER_NEG_LA_1}`
);
export const SpoilerRule: InlineMDRule = {
  match: (text) => text.match(SPOILER_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return `<span data-md="${SPOILER_MD_1}" data-mx-spoiler>${parse(g1)}</span>`;
  },
};

const LINK_ALT = `\\[(.+?)\\]`;
// An address may have brackets of its own, in pairs.
const LINK_URL = `\\((https?:\\/\\/(?:[^\\s()]|\\((?:[^\\s()]|\\([^\\s()]*\\))*\\))+)\\)`;
const LINK_REG_1 = new RegExp(`${LINK_ALT}${LINK_URL}`);
export const LinkRule: InlineMDRule = {
  match: (text) => text.match(LINK_REG_1),
  html: (parse, match) => {
    const [, g1, g2] = match;
    return `<a data-md href="${g2}">${parse(g1)}</a>`;
  },
};

export const INLINE_SEQUENCE_SET = '[*_~`|]';
export const CAP_INLINE_SEQ = `${URL_NEG_LB}${INLINE_SEQUENCE_SET}`;
const ESC_SEQ_1 = `\\\\(${INLINE_SEQUENCE_SET})`;
const ESC_REG_1 = new RegExp(`${URL_NEG_LB}${ESC_SEQ_1}`);
export const EscapeRule: InlineMDRule = {
  match: (text) => text.match(ESC_REG_1),
  html: (parse, match) => {
    const [, g1] = match;
    return g1;
  },
};
