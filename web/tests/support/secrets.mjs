// Secrets a suite sees (a Recovery Key) are never printed: not by a failed
// comparison, and not in what a failure captures of the page.

import { AssertionError } from 'node:assert';
import { createHash } from 'node:crypto';

const digest = (text) => createHash('sha256').update(text).digest('hex');

/**
 * Fails, naming only `what`, unless `actual` is `expected`: the two are
 * compared by digest, so neither appears in the failure.
 */
export const sameSecret = (actual, expected, what) => {
  if (digest(String(actual)) !== digest(String(expected))) {
    throw new AssertionError({
      message: `${what}: not the same (${String(actual).length} characters, ${
        String(expected).length
      } expected)`,
    });
  }
};

/** Fails, naming only `what`, unless `pattern` matches `secret`. */
export const secretMatches = (secret, pattern, what) => {
  if (!pattern.test(String(secret))) {
    throw new AssertionError({ message: `${what}: not of the expected form` });
  }
};

/** What stands in for a secret on the page before a failure is captured. */
export const HIDDEN = '[hidden]';

/**
 * A page expression that replaces every Recovery Key shown with
 * {@link HIDDEN}, and is `true` only once none shows any more: run before a
 * screenshot or a dump of the page's text.
 */
export const HIDE_SECRETS = `(() => {
  const keys = [...document.querySelectorAll('[data-testid="recovery-key"]')];
  keys.forEach((key) => { key.textContent = ${JSON.stringify(HIDDEN)}; });
  return keys.every((key) => key.textContent === ${JSON.stringify(HIDDEN)});
})()`;

/**
 * Captures a failure (`capture`: a screenshot, the page's text) only once
 * `hide` answered `true`: when hiding the keys failed, timed out or answered
 * anything else, nothing of the page is captured.
 *
 * @param {{ hide: () => unknown, capture: () => Promise<void> }} steps
 */
export const captureFailure = async ({ hide, capture }) => {
  const hidden = await Promise.resolve()
    .then(hide)
    .then(
      (answer) => answer === true,
      () => false
    );
  if (!hidden) {
    console.error('The Recovery Key could not be hidden: no screenshot or page text taken.');
    return false;
  }
  await capture();
  return true;
};
