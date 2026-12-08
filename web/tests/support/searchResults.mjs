// Helpers of the search suites.

/**
 * The search results loaded, by event ID: the list draws only the groups
 * near the screen, so it is scrolled from top to bottom and every row seen
 * on the way is counted.
 */
/** Scrolls the search results to their end, where the next page loads. */
export const scrollResultsToEnd = (page) =>
  page.evaluate(() => {
    const first = document.querySelector('[data-testid="search-result-group"]');
    let scroller = first?.parentElement ?? null;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    if (scroller) scroller.scrollTop = scroller.scrollHeight;
  });

export const loadedResults = (page) =>
  page.evaluate(async () => {
    const first = document.querySelector('[data-testid="search-result-group"]');
    let scroller = first?.parentElement ?? null;
    while (
      scroller &&
      !(
        scroller.scrollHeight > scroller.clientHeight + 1 &&
        ['auto', 'scroll'].includes(getComputedStyle(scroller).overflowY)
      )
    ) {
      scroller = scroller.parentElement;
    }
    const ids = new Set();
    const collect = () =>
      document
        .querySelectorAll('[data-testid="search-result"]')
        .forEach((row) => ids.add(row.getAttribute('data-event-id')));
    const frame = () =>
      new Promise((resolve) => {
        requestAnimationFrame(() => requestAnimationFrame(resolve));
      });
    if (!scroller) {
      collect();
      return [...ids];
    }
    scroller.scrollTop = 0;
    await frame();
    for (;;) {
      collect();
      const before = scroller.scrollTop;
      scroller.scrollTop = before + Math.max(100, scroller.clientHeight * 0.8);
      // eslint-disable-next-line no-await-in-loop
      await frame();
      if (scroller.scrollTop === before) break;
    }
    collect();
    scroller.scrollTop = 0;
    return [...ids];
  });
