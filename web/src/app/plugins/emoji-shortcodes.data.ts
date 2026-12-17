import { compileEmojiShortcodes } from './emojiDataBuilder.mjs';

export type CompiledEmojiShortcodes = {
  b: Record<string, string>;
  t: Record<string, string>;
  e: Record<string, string>;
  x: string[];
  f: string[];
  k: string[];
  m: Record<string, [shortcode: string, hexTemplate: string]>;
  s: Record<string, [canonicalHex: string, shortcode: string]>;
};

// Replaced at Vite build/dev time with a pre-compiled JSON literal by the
// `compiledEmojiData` plugin in `vite.config.js`. Under Node/tsx unit tests
// this computes the same payload directly from `emojibase-data`.
export const compiledEmojiShortcodes: CompiledEmojiShortcodes =
  compileEmojiShortcodes() as CompiledEmojiShortcodes;
