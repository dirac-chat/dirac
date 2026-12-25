// Android's own Back in the suites, told apart where it is lost: a gesture
// Android dropped (its touches came too late on a busy emulator) never asks
// the app, and one the app was asked about is the app's to answer.

import { within } from './bounded.mjs';

/**
 * What Android's log (the tags ShellBackPreview, CoreBackPreview and
 * ActivityTaskManager) says became of the Back gestures in it:
 *
 * - `left`: the app was asked and answered that it has nothing to go back to;
 * - `passed`: Android gave the Back to the app;
 * - `dropped`: Android took the touches for no Back, or for one called off;
 * - `none`: nothing about a finished Back.
 *
 * @param {string} log
 * @param {string} pkg
 */
export const backOutcome = (log, pkg) => {
  const lines = log.split('\n');
  if (lines.some((line) => line.includes('moveTaskToBack:') && line.includes(pkg))) return 'left';
  if (lines.some((line) => /onBackNavigationDone\b.*\btriggerBack=true\b/.test(line))) {
    return 'passed';
  }
  if (
    lines.some(
      (line) =>
        /onBackNavigationDone\b.*\btriggerBack=false\b/.test(line) ||
        line.includes('onGestureFinished called while no gesture is started')
    )
  ) {
    return 'dropped';
  }
  return 'none';
};

/**
 * Makes one Back and returns once the app was asked about it. A gesture is
 * made again only where Android's log says that Android dropped it and the
 * app was not asked; every other Back that does not reach the app fails.
 *
 * @param {{
 *   press: () => Promise<unknown>,
 *   asked: () => Promise<number | undefined>,
 *   outcome: () => Promise<ReturnType<typeof backOutcome>>,
 *   say?: (line: string) => void,
 *   attempts?: number,
 *   wait?: number,
 *   every?: number,
 * }} options `asked` counts the Backs the app was asked about, `outcome` reads
 *   the log since the last `press`
 */
export const pressBack = async ({
  press,
  asked,
  outcome,
  say = console.log,
  attempts = 3,
  wait = 15_000,
  every = 200,
}) => {
  const before = await asked();
  for (let attempt = 1; ; attempt += 1) {
    // eslint-disable-next-line no-await-in-loop
    await press();
    const until = Date.now() + wait;
    let became = 'none';
    while (became !== 'dropped') {
      // eslint-disable-next-line no-await-in-loop
      became = await outcome();
      // The page of an app that left may no longer answer.
      if (became === 'left') return;
      // eslint-disable-next-line no-await-in-loop
      const now = await asked();
      if (now !== undefined && now !== before) return;
      if (Date.now() >= until) {
        throw new Error(
          became === 'passed'
            ? 'Android gave the Back to the app, but its page was not asked'
            : "the Back reached neither the app nor Android's log"
        );
      }
      // eslint-disable-next-line no-await-in-loop
      await new Promise((resolve) => {
        setTimeout(resolve, every);
      });
    }
    if (attempt >= attempts) throw new Error(`Android dropped the Back gesture ${attempt} times`);
    say(`Back: Android dropped the gesture and the app was not asked; made again (${attempt})`);
  }
};

/** In the page: notes each Back the app is asked about, and what it did. */
const watchBack = () => {
  const w = /** @type {any} */ (window);
  if (w.backsAsked && w.__diracHandleBack === w.backsAsked.handler) return;
  const handle = w.__diracHandleBack;
  if (!handle) return;
  const backs = w.backsAsked?.backs ?? [];
  const handler = () => {
    // What lies on top of the page has an entry of its own, named after it.
    const [over] = (w.history.state?.__diracModalHistoryToken ?? '').split(':');
    const back = { from: w.history.state?.idx, over, answer: undefined, moved: [] };
    backs.push(back);
    back.answer = handle();
    return back.answer;
  };
  if (!w.backsAsked) {
    w.addEventListener('popstate', () => backs.at(-1)?.moved.push(w.history.state?.idx), true);
  }
  w.backsAsked = { backs, handler };
  w.__diracHandleBack = handler;
};

/**
 * The system's Back for an Android suite, by the gesture or key `press` makes:
 * gives when the one that reached the app was made.
 *
 * @param {{
 *   shell: (command: string) => Promise<{ toString(): string }>,
 *   pkg: string,
 *   press: () => Promise<unknown>,
 *   say?: (line: string) => void,
 * }} options
 */
export const systemBack = ({ shell, pkg, press, say }) => {
  let since = '';
  let pressedAt = 0;
  const run = async (command) => (await shell(command)).toString();
  return async (page) => {
    await page.evaluate(watchBack);
    await pressBack({
      press: async () => {
        since = (await run('date +%s.%N')).trim().slice(0, 14);
        pressedAt = Date.now();
        await press();
      },
      asked: () => within(() => page.evaluate('window.backsAsked?.backs.length'), 2_000),
      outcome: async () =>
        backOutcome(
          await run(
            `logcat -d -T ${since} -s ShellBackPreview CoreBackPreview ActivityTaskManager`
          ),
          pkg
        ),
      say,
    });
    return pressedAt;
  };
};

/** The Backs the app was asked about, for a failure's report. */
export const backsAsked = (page) =>
  within(
    () =>
      page.evaluate(() => {
        const asked = /** @type {any} */ (window).backsAsked;
        if (!asked) return undefined;
        const backs = asked.backs.map(({ from, over, answer, moved }) => ({
          from,
          over,
          answer,
          moved,
        }));
        return JSON.stringify({ backs: backs.slice(-5), now: window.history.state?.idx });
      }),
    5_000
  );
