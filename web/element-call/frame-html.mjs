// Reads Element Call's index.html as HTML, for the checks on where Dirac's
// script (legacy-jwt.js) stands: inject.mjs when it copies the page, and
// scripts/check-web-dist.mjs on the built one. The page is parsed as a
// browser with scripting parses it (parse5): a script counts only where the
// browser makes it a script element of the page, not inside a comment, a
// template, a `noscript`, an `iframe`, another raw-text element or another
// script's escaped text.

import { parse } from 'parse5';

/** Dirac's script as the frame loads it, beside index.html. */
export const LEGACY_JWT_SRC = './legacy-jwt.js';

/** Element Call's module entry. */
const ENTRY_SRC = /^\.\/assets\/index-[\w-]+\.js$/;

const HTML = 'http://www.w3.org/1999/xhtml';
const SVG = 'http://www.w3.org/2000/svg';

/**
 * The page's script elements in document order: `{ start, end, attributes,
 * text, html, closed }`, with `start` and `end` around the whole element in
 * the source, and attributes by lower-case name (the first of a name counts,
 * as the parser keeps it). An SVG script's `href` counts as its `src`.
 * `html` is whether it is an HTML script element (not SVG or MathML), and
 * `closed` whether the source ends it with its own end tag (not the end of
 * the file).
 */
export const scriptElements = (html) => {
  const scripts = [];
  const visit = (node) => {
    if (node.nodeName === 'script') {
      const attributes = {};
      node.attrs.forEach(({ name, value }) => {
        if (!(name in attributes)) attributes[name] = value;
      });
      if (node.namespaceURI === SVG) {
        const href = attributes.href ?? attributes['xlink:href'];
        if (href !== undefined && !('src' in attributes)) attributes.src = href;
      }
      const location = node.sourceCodeLocation;
      if (!location || location.endOffset === undefined) {
        throw new Error('a script without its end');
      }
      scripts.push({
        start: location.startOffset,
        end: location.endOffset,
        attributes,
        text: node.childNodes.map((child) => child.value ?? '').join(''),
        html: node.namespaceURI === HTML,
        closed: location.endTag !== undefined,
      });
    }
    // A template's content is not among its children: it is inert.
    (node.childNodes ?? []).forEach(visit);
  };
  visit(parse(html, { scriptingEnabled: true, sourceCodeLocationInfo: true }));
  return scripts;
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
  // The two scripts the frame needs must be HTML scripts the source ends:
  // an SVG script does not load a `src`, and one cut off by the end of the
  // file may be a page cut short.
  const complete = (script) => script.html && script.closed;
  if (!complete(entries[0])) {
    return "Element Call's index.html has its module entry other than as a complete HTML script";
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
  if (!complete(ours)) {
    return "Element Call's index.html loads legacy-jwt.js other than as a plain script";
  }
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
