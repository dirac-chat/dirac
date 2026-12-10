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

/**
 * Opens the full-page search of the room on screen, as a wide window offers
 * it: the room's header search bar (or, where the window has no room for
 * it, the header's button), scoped to the room, then the column's way to
 * the full page. Where the button leads to the full page itself, that is it.
 */
export const openRoomSearchPage = async (page, options) => {
  const field = page.locator('input[name="searchInput"]');
  const button = page.getByRole('button', { name: 'Search in this room' });
  if (await button.isVisible().catch(() => false)) {
    await button.click();
    const opened = await field
      .waitFor({ timeout: 1_500 })
      .then(() => true)
      .catch(() => false);
    if (opened) return;
  }
  const bar = page.getByRole('textbox', { name: 'Search messages' }).first();
  await bar.click();
  await page
    .getByTestId('header-search-filters')
    .getByText(/^This room, /)
    .click();
  await bar.press('Enter');
  await page
    .getByTestId('search-column')
    .getByRole('button', { name: 'Open the full search' })
    .click(options);
  await field.waitFor(options);
};
