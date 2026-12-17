import { compileEmojiCatalog } from './emojiDataBuilder.mjs';

export type CompiledEmojiSkinTuple = [hexcode: string, unicode: string, label: string];

export type CompiledEmojiTuple = [
  groupIndex: number,
  hexcode: string,
  unicode: string,
  label: string,
  shortcode: string,
  shortcodes?: string[],
  skins?: CompiledEmojiSkinTuple[]
];

// Replaced at Vite build/dev time with a pre-compiled JSON literal by the
// `compiledEmojiData` plugin in `vite.config.js`. Under Node/tsx unit tests
// this computes the same payload directly from `emojibase-data`.
export const compiledEmojiCatalog: CompiledEmojiTuple[] =
  compileEmojiCatalog() as CompiledEmojiTuple[];
