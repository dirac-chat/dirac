import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  compileEmojiCatalog,
  compileEmojiShortcodes,
} from './src/app/plugins/emojiDataBuilder.mjs';

const dataPath = (name) =>
  fileURLToPath(new URL(`./src/app/plugins/${name}`, import.meta.url))
    .split(path.sep)
    .join('/');

/**
 * Puts the emoji data into the bundle already compiled, in place of the two
 * `.data.ts` modules, which would otherwise compile it in the page with code
 * that only runs in Node. Every build of the web client needs it: the app's
 * (`vite.config.js`) and the test harness's (`tests/harness-suites.mjs`).
 */
export function compiledEmojiData() {
  const shortcodesPath = dataPath('emoji-shortcodes.data.ts');
  const catalogPath = dataPath('emoji-catalog.data.ts');
  let shortcodesCode;
  let catalogCode;
  return {
    name: 'dirac-compiled-emoji-data',
    enforce: 'pre',
    load(id) {
      const cleanId = id.split('?')[0].split(path.sep).join('/');
      if (cleanId === shortcodesPath) {
        shortcodesCode ??= `export const compiledEmojiShortcodes = JSON.parse(${JSON.stringify(
          JSON.stringify(compileEmojiShortcodes())
        )});`;
        return shortcodesCode;
      }
      if (cleanId === catalogPath) {
        catalogCode ??= `export const compiledEmojiCatalog = JSON.parse(${JSON.stringify(
          JSON.stringify(compileEmojiCatalog())
        )});`;
        return catalogCode;
      }
      return null;
    },
  };
}
