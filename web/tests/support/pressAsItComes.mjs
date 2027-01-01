import { readFileSync } from 'node:fs';

/**
 * Runs `change` in the page (its source, as a function's body) and presses the
 * button of this name in the very moment it can be pressed: as somebody does
 * whose press was meant for what stood there. With `once` the button may be
 * there before, and is pressed as soon as the page, or its open menu, shows
 * that text; with `true`, as soon as it stands in another place than before.
 */
export const pressAsItComes = (page, name, change, once) =>
  page.evaluate(
    async ([words, act, text]) => {
      const named = () =>
        [...document.querySelectorAll('button')].find(
          (one) =>
            one.textContent?.trim() === words && !one.disabled && one.getClientRects().length > 0
        );
      const place = () => {
        const { left, top } = named()?.getBoundingClientRect() ?? {};
        return `${left} ${top}`;
      };
      const before = place();
      // eslint-disable-next-line no-new-func
      new Function(act)();
      const has = () => {
        if (!text) return true;
        if (text === true) return place() !== before;
        const shown = document.querySelector('[role="menu"]') ?? document.body;
        return shown.innerText.includes(text);
      };
      const find = () => has() && named();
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

const timesOf = (file) => {
  const source = readFileSync(new URL(`../../src/app/${file}`, import.meta.url), 'utf8');
  return (name) => Number(new RegExp(`^const ${name} = (\\d+);`, 'm').exec(source)[1]);
};
const guardTime = timesOf('hooks/useMeantPress.tsx');
const DRAWN_MS = guardTime('DRAWN_MS');
/** Also until the next press is none of a double click with the one before. */
const GUARDED_MS = Math.max(guardTime('REACTS_MS'), timesOf('utils/presses.ts')('DOUBLE_MS'));

/**
 * Waits until a press counts on all that is on the page now: as `useMeantPress`
 * counts it, by the page's own frames and clock, and with the time it says.
 */
export const settled = (page) =>
  page.evaluate(
    ([guarded, drawn]) =>
      new Promise((resolve) => {
        let timer = 0;
        const seen = () => {
          clearTimeout(timer);
          // Timers can come a little early.
          timer = window.setTimeout(resolve, guarded + 5);
        };
        timer = window.setTimeout(seen, drawn);
        requestAnimationFrame(() => {
          clearTimeout(timer);
          timer = window.setTimeout(seen);
        });
      }),
    [GUARDED_MS, DRAWN_MS]
  );

/** Presses what takes no press in the moment it comes, as a person does who has seen it. */
export const pressSettled = async (locator, options) => {
  await locator.waitFor(options);
  await settled(locator.page());
  await locator.click(options);
};
