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

export const graphemes = (text: string): { index: number; segment: string }[] =>
  segmenter ? Array.from(segmenter.segment(text)) : fallbackGraphemes(text);
