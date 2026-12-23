import sanitizeHtml from 'sanitize-html';
import { sanitizeText } from './sanitize';

/** Whether formatted text marks a part of itself as a spoiler, however the mark is written. */
export const hasSpoiler = (formatted: unknown): formatted is string =>
  typeof formatted === 'string' && /data-mx-spoiler/i.test(formatted);

/** What stands for a spoiler that is not open, with the reason its sender gave, if any. */
export const spoilerName = (reason: string | undefined): string =>
  reason?.trim() ? `Spoiler: ${reason.trim()}` : 'Spoiler';

/** What stands on lines of its own, and is kept apart by a space in one line. */
const LINE_ENDS = /<(?:br|hr)\s*\/?>|<\/(?:p|div|li|h[1-6]|blockquote|pre|t[dhr]|summary)\s*>/gi;

/** The words of formatted text in one line, with nothing but its spoilers marked. */
export const onlySpoilers = (formatted: string): string =>
  sanitizeHtml((formatted.split(/<\/mx-reply\s*>/i).pop() ?? '').replace(LINE_ENDS, ' '), {
    allowedTags: ['span'],
    allowedAttributes: { span: ['data-mx-spoiler'] },
    disallowedTagsMode: 'discard',
    nonTextTags: ['style', 'script', 'textarea', 'option', 'noscript', 'mx-reply'],
  });

// In cleaned HTML every tag is closed, in order, its name is in small letters,
// and no sign of a tag stands in a text or in an attribute.
const TAG = /<(\/?)([a-z][a-z0-9]*)((?:"[^"]*"|[^">])*)>/g;
const ATTRIBUTE = /([a-z][a-z-]*)(?:="([^"]*)")?/g;
const VOID = ['br', 'hr', 'img'];

/** The reason of a spoiler as it is written there, or undefined for any other tag. */
const reasonIn = (name: string, attributes: string): string | undefined => {
  if (name !== 'span' || !attributes.includes('data-mx-spoiler')) return undefined;
  const found = Array.from(attributes.matchAll(ATTRIBUTE)).find(
    ([, key]) => key === 'data-mx-spoiler'
  );
  return found && (found[2] ?? '');
};

/** The signs that cleaned text writes otherwise. */
const UNESCAPED: Record<string, string> = {
  '&amp;': '&',
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#39;': "'",
};
const unescaped = (text: string) =>
  text.replace(/&(?:amp|lt|gt|quot|#39);/g, (sign) => UNESCAPED[sign]);

/** Cleaned HTML with something else in place of each spoiler. */
const replaceSpoilers = (clean: string, stand: (reason: string) => string): string => {
  const parts: string[] = [];
  let end = 0;
  let depth = 0;
  // How deep the spoiler began that is being left out.
  let within: number | undefined;
  Array.from(clean.matchAll(TAG)).forEach(
    ({ 0: tag, 1: closes, 2: name, 3: attributes, index }) => {
      if (VOID.includes(name)) return;
      if (closes) {
        depth -= 1;
        if (within === depth) {
          within = undefined;
          end = index + tag.length;
        }
        return;
      }
      const reason = within === undefined ? reasonIn(name, attributes) : undefined;
      if (reason !== undefined) {
        within = depth;
        parts.push(clean.slice(end, index), stand(reason));
      }
      depth += 1;
    }
  );
  if (within === undefined) parts.push(clean.slice(end));
  return parts.join('');
};

/** What can be read of cleaned HTML while its spoilers are closed, with its tags. */
export const outsideSpoilers = (clean: string): string =>
  unescaped(replaceSpoilers(clean, () => ' '));

/** The words of formatted text, each spoiler told by its name in place of its words. */
export const wordsWithoutSpoilers = (formatted: string): string =>
  unescaped(
    replaceSpoilers(onlySpoilers(formatted), (reason) => `[${spoilerName(reason)}]`).replace(
      TAG,
      ''
    )
  )
    .replace(/\s+/g, ' ')
    .trim();

/** What a browser may only move out of a spoiler while it reads it: anything but these. */
const STAYS = /^(?:b|br|code|del|em|font|i|img|s|span|strike|strong|sub|sup|u)$/;

/** The attribute in which a spoiler carries what is in it. */
export const SPOILER_INSIDE = 'data-inside';

/**
 * Cleaned HTML whose spoilers keep what is in them. A browser that reads a
 * paragraph, a table or a link within certain others ends those first, and the
 * spoiler with them; so what holds one of these is carried in an attribute and
 * read by itself. Code shows only its text: with a spoiler in it, all of it is
 * one.
 */
export const separateSpoilers = (clean: string): string => {
  if (!clean.includes('data-mx-spoiler')) return clean;
  type Open = { name: string; attributes: string; at: number; inner: number };
  const open: Open[] = [];
  const parts: string[] = [];
  let copied = 0;
  let spoiler: { root: Open; reason: string; moves: boolean } | undefined;

  const take = (innerEnd: number, end: number) => {
    if (!spoiler) return;
    const { root, reason, moves } = spoiler;
    spoiler = undefined;
    if (!moves) return;
    const attributes = root.attributes.replace(ATTRIBUTE, (attribute, key) =>
      key === 'data-mx-spoiler' ? '' : attribute
    );
    const inside =
      root.name === 'span'
        ? `<span${attributes}>${clean.slice(root.inner, innerEnd)}</span>`
        : clean
            .slice(root.at, end)
            .replace(TAG, (tag, closes, name) => (name === 'span' ? '' : tag));
    parts.push(
      clean.slice(copied, root.at),
      `<span data-mx-spoiler="${reason}" ${SPOILER_INSIDE}="${sanitizeText(inside)}"></span>`
    );
    copied = end;
  };

  Array.from(clean.matchAll(TAG)).forEach(
    ({ 0: tag, 1: closes, 2: name, 3: attributes, index }) => {
      if (VOID.includes(name)) {
        if (spoiler && !STAYS.test(name)) spoiler.moves = true;
        return;
      }
      if (closes) {
        if (open.pop() === spoiler?.root) take(index, index + tag.length);
        return;
      }
      const opened = { name, attributes, at: index, inner: index + tag.length };
      open.push(opened);
      const reason = reasonIn(name, attributes);
      if (spoiler) {
        // One within another is looked at when that one is read.
        if (reason !== undefined || !STAYS.test(name)) spoiler.moves = true;
        return;
      }
      if (reason === undefined) return;
      const code = open.find((one) => one.name === 'pre' || one.name === 'code');
      spoiler = { root: code ?? opened, reason, moves: !!code };
    }
  );
  take(clean.length, clean.length);
  parts.push(clean.slice(copied));
  return parts.join('');
};
