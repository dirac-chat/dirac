// Presses as fast as the two of a double click, also on a page that stands
// still between them and is told of the second long after it was made.

/** Between the two presses of a double click. */
const BETWEEN_MS = 180;
/** Longer than between two presses that are both meant. */
const STILL_MS = 1200;
/** After this a press is no longer the second of the one before. */
const APART_MS = 700;

/**
 * As long as a person takes at least until the next press that is meant, from
 * when the page has drawn what is there: a slow one draws it late.
 */
export const apart = (page) =>
  page.evaluate(
    (ms) =>
      new Promise((resolve) => {
        requestAnimationFrame(() => setTimeout(() => setTimeout(resolve, ms)));
      }),
    APART_MS
  );

/**
 * Lets the page stand still as soon as what `selector` finds, with `text` on
 * it, has come, or has gone if it is there now.
 */
const standStill = (page, selector, text = '') =>
  page.evaluate(
    ([css, words, ms]) => {
      const there = () =>
        [...document.querySelectorAll(css)].some((one) => one.textContent.includes(words));
      const before = there();
      const changes = new MutationObserver(() => {
        if (there() === before) return;
        changes.disconnect();
        const until = performance.now() + ms;
        while (performance.now() < until);
      });
      changes.observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    [selector, text, STILL_MS]
  );

/** Moves the dialog or form with `text` on it by so many pixels, as soon as it comes. */
const layOver = (page, text, x, y) =>
  page.evaluate(
    ([words, across, down]) => {
      const holds = (one) => one.textContent.includes(words);
      const comes = new MutationObserver(() => {
        const portal = [...document.querySelectorAll('#portalContainer > *')];
        const found = portal.find(holds) ?? [...document.forms].find(holds);
        if (!found) return;
        comes.disconnect();
        found.style.translate = `${across}px ${down}px`;
      });
      comes.observe(document.body, { subtree: true, childList: true, characterData: true });
    },
    [text, x, y]
  );

/**
 * Playwright's Firefox gives a press the time at which the page is told of it.
 * This gives the second of the next two the time that a hand's would have.
 */
const stampSecond = (page) =>
  page.evaluate((between) => {
    let first;
    let count = 0;
    const listeners = new AbortController();
    const stamp = (evt, at) => Object.defineProperty(evt, 'timeStamp', { value: at });
    const down = (evt) => {
      count += 1;
      if (count === 1) first = evt.timeStamp;
      else if (count === 2) stamp(evt, first + between);
      else listeners.abort();
    };
    const click = (evt) => {
      if (count === 2) stamp(evt, first + between + 10);
    };
    const options = { capture: true, signal: listeners.signal };
    window.addEventListener('pointerdown', down, options);
    window.addEventListener('keydown', down, options);
    window.addEventListener('click', click, options);
  }, BETWEEN_MS);
const isFirefox = (page) => page.context().browser().browserType().name() === 'firefox';

/** Where a finger would press it: well inside of its end. */
export const placeOf = async (locator) => {
  const { x, y, width, height } = await locator.boundingBox();
  return [x + width - 8, y + height / 2];
};

/**
 * Presses `locator` twice in the same place. With `still`, `[selector, text]`,
 * the page stands still in between. `under`, `[text, place]`, moves the dialog
 * or form with this text, which the first press opens, so that this place of
 * it lies under the second, as it does in a window of the right size.
 *
 * @param {import('playwright-core').Page} page
 * @param {import('playwright-core').Locator} locator
 * @param {{ still?: [string, string?], under?: [string, number[]] }} [options]
 */
export const pressTwice = async (page, locator, { still, under } = {}) => {
  await locator.waitFor();
  await apart(page);
  const place = await placeOf(locator);
  await page.mouse.move(place[0], place[1]);
  if (under) await layOver(page, under[0], place[0] - under[1][0], place[1] - under[1][1]);
  if (still) await standStill(page, still[0], still[1]);
  if (isFirefox(page)) await stampSecond(page);
  // Not awaited one by one: a page that stands still answers none.
  const press = () => [page.mouse.down(), page.mouse.up()];
  const sent = press();
  await page.waitForTimeout(BETWEEN_MS);
  sent.push(...press());
  await Promise.all(sent);
  await page.waitForTimeout(300);
};

/** Presses Enter twice, the first time on `locator`. */
export const enterTwice = async (page, locator) => {
  await locator.waitFor();
  await apart(page);
  await locator.focus();
  if (isFirefox(page)) await stampSecond(page);
  const sent = [page.keyboard.press('Enter')];
  await page.waitForTimeout(BETWEEN_MS);
  sent.push(page.keyboard.press('Enter'));
  await Promise.all(sent);
  await page.waitForTimeout(300);
};
