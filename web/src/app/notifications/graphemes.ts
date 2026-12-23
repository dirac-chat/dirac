/// <reference lib="es2022.intl" />
import { EMOJI_PATTERN } from '../utils/regex';

const segmenter =
  typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : undefined;

/** Older webviews use the renderer's complete emoji pattern plus combining clusters. */
export const fallbackGraphemes = (text: string): { index: number; segment: string }[] => {
  const result: { index: number; segment: string }[] = [];
  const appendText = (start: number, end: number) => {
    const clusters =
      /(?:[\u1100-\u1112][\u1161-\u1175]|[\uac00-\ud7a3])[\u11a8-\u11c2]?\p{M}*|\P{M}\p{M}*|\p{M}+/gu;
    Array.from(text.slice(start, end).matchAll(clusters)).forEach((match) =>
      result.push({ index: start + (match.index ?? 0), segment: match[0] })
    );
  };
  let cursor = 0;
  // EMOJI_PATTERN is expressed as UTF-16 surrogate pairs, as in the renderer.
  Array.from(text.matchAll(new RegExp(EMOJI_PATTERN, 'g'))).forEach((match) => {
    const index = match.index ?? 0;
    appendText(cursor, index);
    result.push({ index, segment: match[0] });
    cursor = index + match[0].length;
  });
  appendText(cursor, text.length);
  return result;
};

const graphemes = (text: string): { index: number; segment: string }[] =>
  segmenter ? Array.from(segmenter.segment(text)) : fallbackGraphemes(text);

/** Whether a grapheme surely ends here: between two characters of ASCII, but for a CR LF. */
const endsAfter = (text: string, at: number): boolean =>
  at + 1 >= text.length ||
  (text.charCodeAt(at) < 128 &&
    text.charCodeAt(at + 1) < 128 &&
    !(text.charCodeAt(at) === 13 && text.charCodeAt(at + 1) === 10));

/**
 * Calls `each` with every grapheme of a text, in order. Only the parts that
 * need it are taken apart by the segmenter, which is slow on a long text.
 */
export const eachGrapheme = (text: string, each: (start: number, end: number) => void): void => {
  let at = 0;
  while (at < text.length) {
    let end = at;
    while (!endsAfter(text, end)) end += 1;
    end += 1;
    if (end === at + 1) each(at, end);
    else {
      const from = at;
      graphemes(text.slice(from, end)).forEach(({ index, segment }) =>
        each(from + index, from + index + segment.length)
      );
    }
    at = end;
  }
};
