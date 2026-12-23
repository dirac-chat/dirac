// The page's clock, for suites that decide themselves how much time passes.

/**
 * Stops the page's clock a moment ahead of where it is. A slow machine may take
 * longer than that moment to get there: then it is tried again.
 */
export const stopClock = async (/** @type {import('playwright-core').Page} */ page) => {
  for (;;) {
    const now = await page.evaluate(() => Date.now());
    try {
      await page.clock.pauseAt(now + 1_000);
      return;
    } catch (error) {
      if (!String(error).includes('Cannot fast-forward to the past')) throw error;
    }
  }
};
