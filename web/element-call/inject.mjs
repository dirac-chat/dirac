// Puts Dirac's own script (legacy-jwt.js) into Element Call's index.html,
// right before Element Call's module entry, so that it runs first: in the
// packaged build and when the dev server serves the frame. The page is read
// as HTML (frame-html.mjs), and the copy fails when the entry is not where
// this expects it, so that an update of Element Call cannot drop the script,
// or run code before it, without anyone noticing.

import { LEGACY_JWT_SRC, frameScriptProblem, scriptElements } from './frame-html.mjs';

/** The script tag put in. */
export const LEGACY_JWT_TAG = `<script src="${LEGACY_JWT_SRC}"></script>`;

const fail = (problem) =>
  new Error(`${problem}: check web/element-call/inject.mjs against the new Element Call`);

/**
 * `html` with the script before Element Call's module entry. Throws unless
 * the page is as `frameScriptProblem` wants it, before and after.
 */
export const withLegacyJwt = (html) => {
  const before = frameScriptProblem(html, false);
  if (before) throw fail(before);
  const scripts = scriptElements(html);
  const entry = scripts[scripts.length - 1];
  const result = html.slice(0, entry.start) + LEGACY_JWT_TAG + html.slice(entry.start);
  const after = frameScriptProblem(result, true);
  if (after) throw fail(after);
  return result;
};
