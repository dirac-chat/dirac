/**
 * Runs `change` in the page (its source, as a function's body) and presses the
 * button of this name in the very moment it can be pressed: as somebody does
 * whose press was meant for what stood there. With `once` the button may be
 * there before, and is pressed as soon as the page shows that text.
 */
export const pressAsItComes = (page, name, change, once) =>
  page.evaluate(
    async ([words, act, text]) => {
      // eslint-disable-next-line no-new-func
      new Function(act)();
      const find = () =>
        (!text || document.body.innerText.includes(text)) &&
        [...document.querySelectorAll('button')].find(
          (one) =>
            one.textContent?.trim() === words && !one.disabled && one.getClientRects().length > 0
        );
      for (let frames = 0; frames < 600; frames += 1) {
        const button = find();
        if (button) {
          button.click();
          return;
        }
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
      }
      throw new Error(`"${words}" never came`);
    },
    [name, change, once]
  );

/** How long a button has to stand there before a press on it surely counts, also on a slow page. */
const SETTLED_MS = 600;
export const settled = (page) => page.waitForTimeout(SETTLED_MS);

/** Presses what takes no press in the moment it comes, as a person does who has seen it. */
export const pressSettled = async (locator, options) => {
  await locator.waitFor(options);
  await settled(locator.page());
  await locator.click(options);
};
