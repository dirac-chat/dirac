/** What stands for a hidden part of a message where nothing can uncover it. */
const SPOILER = 'Spoiler';

const TAG = /<(\/?)([a-z][^\s/>]*)((?:"[^"]*"|'[^']*'|[^'">])*)>/gi;
/** Elements that end a line. */
const LINES = /^(?:br|p|div|h[1-6]|li|ul|ol|blockquote|pre|table|tr|hr|details|summary)$/;
/** Elements whose words a message never shows. */
const LEFT_OUT = /^(?:mx-reply|script|style|textarea|option|noscript)$/;
/** Elements without an end. */
const VOID = /^(?:br|hr|img|input|wbr)$/;

const NAMED: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};
const decoded = (text: string): string =>
  text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, name: string) => {
    if (!name.startsWith('#')) return NAMED[name.toLowerCase()] ?? whole;
    const code = /^#x/i.test(name) ? parseInt(name.slice(2), 16) : Number(name.slice(1));
    return code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : whole;
  });

/** The names of a tag's attributes, not what stands in their values. */
const attributes = (rest: string): string[] =>
  (rest.replace(/=\s*(?:"[^"]*"|'[^']*'|[^\s"'>]+)/g, ' ').match(/[^\s/]+/g) ?? []).map((name) =>
    name.toLowerCase()
  );

const hides = (rest: string): boolean => attributes(rest).includes('data-mx-spoiler');

/** Whether a formatted message hides a part of itself, or could. */
export const hidesSomething = (html: string): boolean => /data-mx-spoiler/i.test(html);

/**
 * The words of a formatted message as they read before anything is uncovered:
 * each hidden part reads "Spoiler". A hidden part that is never closed goes on
 * to the end: too much is hidden rather than too little.
 */
export const hiddenText = (html: string): string => {
  const source = html.replace(/<!--[\s\S]*?(?:-->|$)/g, '');
  let shown = '';
  let from = 0;
  // Inside a hidden or left out element: its name, and how many of that name are open.
  let inside: { name: string; open: number } | undefined;
  let hiddenTo = -1;
  const write = (text: string) => {
    if (!inside) shown += decoded(text);
  };
  Array.from(source.matchAll(TAG)).forEach((tag) => {
    write(source.slice(from, tag.index));
    from = tag.index + tag[0].length;
    const [, end, given, rest] = tag;
    const name = given.toLowerCase();
    if (inside) {
      if (name === inside.name) inside.open += end ? -1 : 1;
      if (inside.open === 0) inside = undefined;
    } else if (!end && !VOID.test(name) && LEFT_OUT.test(name)) {
      inside = { name, open: 1 };
    } else if (!end && hides(rest)) {
      // Another right after it is one with it, as where a part of it is bold.
      if (hiddenTo !== shown.length) shown += SPOILER;
      hiddenTo = shown.length;
      if (!VOID.test(name)) inside = { name, open: 1 };
    } else if (LINES.test(name)) {
      shown += '\n';
    }
  });
  write(source.slice(from));
  // A tag too broken to be told from words: nothing of it shows.
  if (hidesSomething(shown)) return SPOILER;
  return shown
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .join('\n');
};
