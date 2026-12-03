// Puts Dirac's own script (legacy-jwt.js) into Element Call's index.html,
// right before Element Call's module entry, so that it runs first: in the
// packaged build and when the dev server serves the frame. The build fails
// when the entry is not where this expects it, so that an update of Element
// Call cannot drop the script without anyone noticing.

/** The script tag put in, as the frame loads it, beside index.html. */
export const LEGACY_JWT_TAG = '<script src="./legacy-jwt.js"></script>';

/** Element Call's module entry, as its index.html has it. */
const ENTRY = /<script type="module" crossorigin src="\.\/assets\/index-[\w-]+\.js"><\/script>/g;

/**
 * `html` with the script before Element Call's module entry. Throws unless
 * the entry is there exactly once, after every other script of the page's
 * head, and the script is not there yet.
 */
export const withLegacyJwt = (html) => {
  const entries = html.match(ENTRY) ?? [];
  if (entries.length !== 1) {
    throw new Error(
      `Element Call's index.html has ${entries.length} module entries where one was expected: ` +
        'check web/element-call/inject.mjs against the new Element Call'
    );
  }
  if (html.includes(LEGACY_JWT_TAG)) {
    throw new Error("Element Call's index.html has Dirac's script already");
  }
  const at = html.indexOf(entries[0]);
  const scriptsBefore = (html.slice(0, at).match(/<script\b/g) ?? []).length;
  const scriptsAll = (html.match(/<script\b/g) ?? []).length;
  if (scriptsAll !== scriptsBefore + 1) {
    throw new Error("Element Call's index.html has scripts after its module entry");
  }
  return html.slice(0, at) + LEGACY_JWT_TAG + html.slice(at);
};
