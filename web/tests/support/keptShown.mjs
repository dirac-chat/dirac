// Watches a page while its data changes underneath: every selector in
// `shown` must match something at every DOM change and every frame, every
// text in `shownText` must be on the page, and every selector in `hidden`
// must match nothing. The rule it checks: what is
// on screen never disappears, empties or flashes another state because its
// data was refreshed; only the user's act takes it away.

/**
 * Starts watching. The returned function stops and resolves to what broke
 * the rule (an empty list when nothing did), with the number of checks made.
 *
 * @param {import('playwright-core').Page} page
 * @param {{ shown?: string[], shownText?: string[], hidden?: string[] }} rule
 * @returns {Promise<() => Promise<{ broken: string[], checks: number }>>}
 */
export const watchKeptShown = async (page, { shown = [], shownText = [], hidden = [] }) => {
  const key = `__keptShown${Date.now()}${Math.random().toString(36).slice(2)}`;
  await page.evaluate(
    /** @param {[string, string[], string[], string[]]} rule */
    ([name, mustShow, mustRead, mustHide]) => {
      /** @type {{ broken: string[], checks: number, running: boolean, stop?: () => void }} */
      const state = { broken: [], checks: 0, running: true };
      const look = (why) => {
        state.checks += 1;
        mustShow.forEach((selector) => {
          if (!document.querySelector(selector)) state.broken.push(`${why}: ${selector} gone`);
        });
        const text = mustRead.length > 0 ? document.body.innerText : '';
        mustRead.forEach((wanted) => {
          if (!text.includes(wanted)) state.broken.push(`${why}: "${wanted}" gone`);
        });
        mustHide.forEach((selector) => {
          if (document.querySelector(selector)) state.broken.push(`${why}: ${selector} shown`);
        });
      };
      look('start');
      const observer = new MutationObserver(() => look('change'));
      observer.observe(document, { subtree: true, childList: true, attributes: true });
      const frame = () => {
        if (!state.running) return;
        look('frame');
        requestAnimationFrame(frame);
      };
      requestAnimationFrame(frame);
      state.stop = () => {
        state.running = false;
        observer.disconnect();
      };
      /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (window))[name] = state;
    },
    /** @type {[string, string[], string[], string[]]} */ ([key, shown, shownText, hidden])
  );
  return async () =>
    page.evaluate((name) => {
      const state = /** @type {{ stop: () => void, broken: string[], checks: number }} */ (
        /** @type {Record<string, unknown>} */ (/** @type {unknown} */ (window))[name]
      );
      state.stop();
      delete (/** @type {Record<string, unknown>} */ (/** @type {unknown} */ (window))[name]);
      return { broken: state.broken.slice(0, 10), checks: state.checks };
    }, key);
};
