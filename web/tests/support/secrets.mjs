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
 * A page script that replaces every Recovery Key shown with {@link HIDDEN},
 * to run before a screenshot or a dump of the page's text.
 */
export const HIDE_SECRETS = `for (const element of document.querySelectorAll('[data-testid="recovery-key"]')) element.textContent = ${JSON.stringify(
  HIDDEN
)};`;
