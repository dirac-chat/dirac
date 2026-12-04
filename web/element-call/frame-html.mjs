// Reads Element Call's index.html as HTML, for the checks on where Dirac's
// script (legacy-jwt.js) stands: inject.mjs when it copies the page, and
// scripts/check-web-dist.mjs on the built one. Comments are skipped, a tag
// ends at the first `>` outside a quoted attribute value, a script's (or
// another raw-text element's) content ends at its first closing tag (its
// name followed by white space, `/` or `>`), and scripts inside a
// `<template>` are not the page's, as an HTML parser reads them.

/** Dirac's script as the frame loads it, beside index.html. */
export const LEGACY_JWT_SRC = './legacy-jwt.js';

/** Element Call's module entry. */
const ENTRY_SRC = /^\.\/assets\/index-[\w-]+\.js$/;

const RAW_TEXT = /^<(script|style|textarea|title)(?=[\s/>])/i;
const TEMPLATE = /^<(\/?)template(?=[\s/>])/i;

/** Where the closing tag of raw-text element `name` starts, from `from`. */
const closingTag = (html, name, from) => {
  const close = new RegExp(`</${name}(?=[\\s/>])`, 'gi');
  close.lastIndex = from;
  return close.exec(html)?.index ?? -1;
};
const ATTRIBUTE = /([^\s"'>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/** Where the tag that starts at `at` (a `<`) ends: past its `>`. */
const endOfTag = (html, at) => {
  let quote;
  for (let i = at + 1; i < html.length; i += 1) {
    const c = html[i];
    if (quote) {
      if (c === quote) quote = undefined;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '>') {
      return i + 1;
    }
  }
  throw new Error('a tag without its end');
};

/** A start tag's attributes, by lower-case name; the first of a name counts. */
const attributesOf = (text) => {
  const attributes = {};
  for (const [, name, double, single, bare] of text.matchAll(ATTRIBUTE)) {
    const key = name.toLowerCase();
    if (!(key in attributes)) attributes[key] = double ?? single ?? bare ?? '';
  }
  return attributes;
};

/**
 * The page's script elements in document order: `{ start, end, attributes,
 * text }`, with `start` and `end` around the whole element.
 */
export const scriptElements = (html) => {
  const scripts = [];
  // How many templates the parser is in: what they hold is inert.
  let templates = 0;
  let at = 0;
  for (;;) {
    const open = html.indexOf('<', at);
    if (open < 0) return scripts;
    if (html.startsWith('<!--', open)) {
      const end = html.indexOf('-->', open + 4);
      if (end < 0) throw new Error('a comment without its end');
      at = end + 3;
    } else if (/^<[!/?a-zA-Z]/.test(html.slice(open, open + 2))) {
      const tagEnd = endOfTag(html, open);
      const raw = RAW_TEXT.exec(html.slice(open, open + 12));
      const template = TEMPLATE.exec(html.slice(open, open + 12));
      if (template) templates = template[1] ? Math.max(0, templates - 1) : templates + 1;
      if (raw) {
        const name = raw[1].toLowerCase();
        const close = closingTag(html, name, tagEnd);
        if (close < 0) throw new Error(`a ${name} without its end`);
        const end = endOfTag(html, close);
        if (name === 'script' && templates === 0) {
          scripts.push({
            start: open,
            end,
            attributes: attributesOf(html.slice(open + 1 + name.length, tagEnd - 1)),
            text: html.slice(tagEnd, close),
          });
        }
        at = end;
      } else {
        at = tagEnd;
      }
    } else {
      at = open + 1;
    }
  }
};

const isLegacy = (script) =>
  typeof script.attributes.src === 'string' && /(^|\/)legacy-jwt\.js$/.test(script.attributes.src);

const isEntry = (script) =>
  script.attributes.type === 'module' &&
  typeof script.attributes.src === 'string' &&
  ENTRY_SRC.test(script.attributes.src);

/**
 * What is wrong with the scripts of Element Call's page around its module
 * entry, or undefined. With `withScript`, Dirac's script must be there once,
 * as a plain script of its own (no other attribute, no content), right before
 * the entry with nothing but white space between; without, it must not be
 * there at all. Either way the entry is there once, no script follows it,
 * and every script before it is inline and does not name `fetch`, so that
 * nothing can take the frame's `fetch` before Dirac's script does.
 */
export const frameScriptProblem = (html, withScript) => {
  let scripts;
  try {
    scripts = scriptElements(html);
  } catch (error) {
    return `Element Call's index.html cannot be read: ${error.message}`;
  }
  const entries = scripts.filter(isEntry);
  if (entries.length !== 1) {
    return `Element Call's index.html has ${entries.length} module entries where one was expected`;
  }
  const entry = scripts.indexOf(entries[0]);
  if (entry !== scripts.length - 1)
    return "Element Call's index.html has scripts after its module entry";
  const legacy = scripts.filter(isLegacy);
  if (!withScript) {
    return legacy.length === 0 ? undefined : "Element Call's index.html has Dirac's script already";
  }
  if (legacy.length !== 1) {
    return `Element Call's index.html loads legacy-jwt.js ${legacy.length} times where once was expected`;
  }
  const ours = legacy[0];
  if (scripts.indexOf(ours) !== entry - 1 || html.slice(ours.end, entries[0].start).trim() !== '') {
    return "Element Call's index.html does not load legacy-jwt.js right before its module entry";
  }
  if (
    Object.keys(ours.attributes).join() !== 'src' ||
    ours.attributes.src !== LEGACY_JWT_SRC ||
    ours.text !== ''
  ) {
    return "Element Call's index.html loads legacy-jwt.js other than as a plain script";
  }
  const earlier = scripts.slice(0, entry - 1);
  if (earlier.some((script) => 'src' in script.attributes || /\bfetch\b/.test(script.text))) {
    return "Element Call's index.html has a script before legacy-jwt.js that loads code or names fetch";
  }
  return undefined;
};
