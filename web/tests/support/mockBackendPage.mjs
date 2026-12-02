// What a suite reads of the mock backend in its page (`exposeMockBackend` in
// `mockBackend.tsx`).

/**
 * The commands and streams that no handler or fixture answered.
 * @param {import('playwright-core').Page} page
 * @returns {Promise<string[]>}
 */
export const unhandled = (page) =>
  page.evaluate(() => /** @type {any} */ (window).mockBackend.unhandled());
