// Run with a local Vite server: HOOKS_TEST_URL=http://127.0.0.1:8082 node tests/hooks.browser.mjs
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.HOOKS_TEST_BROWSER ?? 'msedge');
const base = process.env.HOOKS_TEST_URL ?? 'http://127.0.0.1:8082';
const errors = [];
const failed = [];
let passed = 0;

/** A page with the hooks, each run of the cases on one of its own. */
const open = async (options = {}, prepare = undefined) => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 800 }, ...options });
  const page = await context.newPage();
  page.on('pageerror', (error) => errors.push(error.message));
  await prepare?.(page);
  await page.goto(`${base}/tests/hooks.html`);
  await page.waitForFunction(() => window.hookTests);
  return page;
};

const test = async (name, run) => {
  try {
    await run();
    passed += 1;
  } catch (error) {
    failed.push(name);
    console.error(`FAILED ${name}\n${error.message}\n`);
  }
};

/** What an asynchronous call tells, and what its caller gets. */
const asyncCases = async (page, strict, mode) => {
  await test(`a call is loading, then has its answer (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      t.clear();
      t.async.mount({ by: 'a', to: 'told' }, on);
      const answer = { rooms: 2 };
      const call = t.async.latest('first', 2);
      const asked = t.asks.map(({ by, args }) => ({ by, args }));
      await t.settle();
      const before = t.heard.map(({ args }) => args[0]);
      t.asks[0].resolve(answer);
      const got = await call;
      await t.settle();
      const states = t.heard.map(({ args }) => args[0]);
      return { asked, before, states, same: got === answer && states[1].data === answer };
    }, strict);
    // The work starts within the call itself.
    assert.deepEqual(seen.asked, [{ by: 'a', args: ['first', 2] }]);
    assert.deepEqual(seen.before, [{ status: 'loading' }]);
    assert.deepEqual(seen.states, [
      { status: 'loading' },
      { status: 'success', data: { rooms: 2 } },
    ]);
    assert.ok(seen.same, 'the caller and the state do not have the very answer');
  });

  await test(`a failed call is told, and fails for its caller too (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const run = async (by) => {
        t.clear();
        t.async.mount({ by, to: 'told' }, on);
        const error = new Error('unreachable');
        const call = t.async.latest();
        t.asks[0]?.reject(error);
        const caught = await call.then(
          () => undefined,
          (e) => e
        );
        await t.settle();
        const states = t.heard.map(({ args }) => args[0]);
        return {
          statuses: states.map(({ status }) => status),
          same: states[1]?.error === caught && (by === 'thrower' || caught === error),
          message: caught?.message,
        };
      };
      return { rejected: await run('a'), thrown: await run('thrower') };
    }, strict);
    assert.deepEqual(seen.rejected, {
      statuses: ['loading', 'error'],
      same: true,
      message: 'unreachable',
    });
    // One that throws before it has a promise fails the same way.
    assert.deepEqual(seen.thrown, {
      statuses: ['loading', 'error'],
      same: true,
      message: 'thrown at once',
    });
  });

  await test(`only the newest call counts, in whatever order they end (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const run = async (order, lateFails) => {
        t.clear();
        t.async.mount({ by: 'a', to: 'told' }, on);
        const outcomes = [];
        ['old', 'new'].forEach((name) => {
          t.async.latest(name).then(
            (value) => outcomes.push(`${name}: ${value}`),
            (error) => outcomes.push(`${name}: ${error instanceof Error ? 'refused' : 'odd'}`)
          );
        });
        for (const name of order) {
          const ask = t.asks.find(({ args }) => args[0] === name);
          if (name === 'old' && lateFails) ask.reject(new Error('late failure'));
          else ask.resolve(`answer of ${name}`);
          await t.settle();
        }
        const states = t.heard.map(({ args }) => args[0]);
        return {
          outcomes: outcomes.sort(),
          ends: states.filter(({ status }) => status !== 'loading'),
          last: states[states.length - 1].status,
        };
      };
      return [
        await run(['old', 'new'], false),
        await run(['new', 'old'], false),
        await run(['old', 'new'], true),
        await run(['new', 'old'], true),
      ];
    }, strict);
    seen.forEach((one) =>
      assert.deepEqual(one, {
        outcomes: ['new: answer of new', 'old: refused'],
        ends: [{ status: 'success', data: 'answer of new' }],
        last: 'success',
      })
    );
  });

  await test(`a call that ends after the component went tells its caller alone (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const run = async (end) => {
        t.clear();
        t.async.mount({ by: 'a', to: 'told' }, on);
        const call = t.async.latest();
        await t.settle();
        t.async.unmount();
        await t.settle();
        end(t.asks[0]);
        const outcome = await call.catch((error) => error.message);
        await t.settle();
        return { outcome, statuses: t.heard.map(({ args }) => args[0].status) };
      };
      return [
        await run((ask) => ask.resolve('late')),
        await run((ask) => ask.reject(new Error('late failure'))),
      ];
    }, strict);
    assert.deepEqual(seen, [
      { outcome: 'late', statuses: ['loading'] },
      { outcome: 'late failure', statuses: ['loading'] },
    ]);
  });

  await test(`the function stays the same until what it was given changes (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      t.clear();
      t.async.mount({ by: 'a', to: 'told' }, on);
      const first = t.async.latest;
      t.async.render();
      const again = t.async.latest === first;
      first().catch(() => undefined);
      t.asks[0].resolve(1);
      await t.settle();
      t.async.render();
      const answered = t.async.latest === first;
      t.async.render({ to: 'told-too' });
      const otherListener = t.async.latest === first;
      const second = t.async.latest;
      t.async.render({ by: 'b' });
      const otherCallback = t.async.latest === second;
      t.asyncCallback.mount({ by: 'a' }, on);
      const run = t.asyncCallback.latest[1];
      run();
      await t.settle();
      t.asks[1].resolve(1);
      await t.settle();
      const kept = t.asyncCallback.latest[1] === run;
      t.asyncCallback.render({ by: 'b' });
      const changed = t.asyncCallback.latest[1] !== run;
      return { again, answered, otherListener, otherCallback, kept, changed };
    }, strict);
    assert.deepEqual(seen, {
      again: true,
      answered: true,
      otherListener: false,
      otherCallback: false,
      kept: true,
      changed: true,
    });
  });

  await test(`loading shows before the browser does anything else (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      t.clear();
      t.asyncCallback.mount({ by: 'a' }, on);
      const idle = t.asyncCallback.latest[0].status;
      t.asyncCallback.latest[1]();
      // Promises alone: no task, no frame and no input event in between.
      for (let turn = 0; turn < 5; turn += 1) await Promise.resolve();
      return [idle, t.asyncCallback.latest[0].status];
    }, strict);
    assert.deepEqual(seen, ['idle', 'loading']);
  });

  await test(`a call made again keeps the last answer until the next one (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const now = () => t.line(t.asyncCallback.latest[0]);
      t.clear();
      t.asyncCallback.mount({ by: 'a' }, on);
      const shown = [];
      const call = async () => {
        t.asyncCallback.latest[1]().catch(() => undefined);
        await t.settle();
        shown.push(now());
      };
      await call();
      t.asks[0].resolve('one');
      await t.settle();
      shown.push(now());
      await call();
      // Once more before that one ended.
      await call();
      t.asks[1].resolve('late');
      await t.settle();
      shown.push(now());
      t.asks[2].resolve('two');
      await t.settle();
      shown.push(now());
      return shown;
    }, strict);
    assert.deepEqual(seen, [
      'loading -',
      'success one',
      'loading one',
      'loading one',
      'loading one',
      'success two',
    ]);
  });

  await test(`a failed call keeps the last answer, for its own callback (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      /** The state's status, and the answer it still carries. */
      const now = () => {
        const [state] = t.asyncCallback.latest;
        if ('data' in state) return `${state.status} ${state.data}`;
        return `${state.status} ${('previous' in state && state.previous) || '-'}`;
      };
      const shown = [];
      const call = async (end) => {
        t.asyncCallback.latest[1]().catch(() => undefined);
        await t.settle();
        shown.push(now());
        end(t.asks[t.asks.length - 1]);
        await t.settle();
        shown.push(now());
      };
      const fail = (ask) => ask.reject(new Error('unreachable'));
      t.clear();
      t.asyncCallback.mount({ by: 'room a' }, on);
      await call(fail);
      const nothingYet = 'previous' in t.asyncCallback.latest[0];
      await call((ask) => ask.resolve('one'));
      await call(fail);
      await call(fail);
      await call((ask) => ask.resolve('two'));
      t.asyncCallback.render({ by: 'room b' });
      await call(fail);
      // A component that keeps the state itself is told the same.
      t.clear();
      t.async.mount({ by: 'a', to: 'told' }, on);
      const load = () => t.async.latest().catch(() => undefined);
      load();
      t.asks[0].resolve('kept');
      await t.settle();
      load();
      fail(t.asks[1]);
      await t.settle();
      const { status, previous } = t.heard[t.heard.length - 1].args[0];
      return { nothingYet, shown, told: { status, previous } };
    }, strict);
    assert.deepEqual(seen, {
      nothingYet: false,
      shown: [
        ...['loading -', 'error -', 'loading -', 'success one'],
        ...['loading one', 'error one', 'loading one', 'error one'],
        ...['loading one', 'success two', 'loading -', 'error -'],
      ],
      told: { status: 'error', previous: 'kept' },
    });
  });

  await test(`another callback starts without the last one's answer (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const now = () => t.line(t.asyncCallback.latest[0]);
      t.clear();
      t.asyncCallback.mount({ by: 'room a' }, on);
      t.asyncCallback.latest[1]();
      t.asks[0].resolve('of a');
      await t.settle();
      const shown = [now()];
      t.asyncCallback.latest[1]().catch(() => undefined);
      await t.settle();
      // The second read of room a is still on its way.
      t.asyncCallback.render({ by: 'room b' });
      t.asyncCallback.latest[1]();
      await t.settle();
      shown.push(now());
      t.asks[1].resolve('of a, late');
      await t.settle();
      shown.push(now());
      t.asks[2].resolve('of b');
      await t.settle();
      shown.push(now());
      return shown;
    }, strict);
    assert.deepEqual(seen, ['success of a', 'loading -', 'loading -', 'success of b']);
  });

  await test(`a value loads by itself, and again for another callback (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const now = () => t.line(t.asyncValue.latest[0]);
      const newest = () => t.asks[t.asks.length - 1];
      t.clear();
      t.asyncValue.mount({ by: 'room a' }, on);
      await t.settle();
      const shown = [now()];
      const mounted = t.asks.length;
      newest().resolve('of a');
      await t.settle();
      shown.push(now());
      t.asyncValue.render();
      await t.settle();
      const rendered = t.asks.length - mounted;
      t.asyncValue.latest[1]();
      await t.settle();
      shown.push(now());
      newest().resolve('of a again');
      await t.settle();
      shown.push(now());
      const asked = t.asks.length;
      t.asyncValue.render({ by: 'room b' });
      await t.settle();
      const changed = t.asks.slice(asked).map(({ by }) => by);
      shown.push(now());
      // A failure is in the state, and nowhere else: the page would report
      // a rejection that nobody took.
      newest().reject(new Error('unreachable'));
      await t.settle();
      shown.push(now());
      return { mounted, rendered, changed, shown };
    }, strict);
    assert.deepEqual(seen, {
      mounted: strict ? 2 : 1,
      rendered: 0,
      changed: ['room b'],
      shown: [
        'loading -',
        'success of a',
        'loading of a',
        'success of a again',
        'loading -',
        'error unreachable',
      ],
    });
  });

  await test(`alive is true while mounted, and the same function (${mode})`, async () => {
    const seen = await page.evaluate((on) => {
      const t = window.hookTests;
      t.alive.mount({}, on);
      const alive = t.alive.latest;
      const mounted = alive();
      t.alive.render({ again: 1 });
      const same = t.alive.latest === alive;
      const rendered = alive();
      t.alive.unmount();
      return { mounted, same, rendered, unmounted: alive() };
    }, strict);
    assert.deepEqual(seen, { mounted: true, same: true, rendered: true, unmounted: false });
  });
};

/** The row chosen in a list, by the arrow keys. */
const listCases = async (page, strict, mode) => {
  await test(`the chosen row goes round at both ends, and back to the first (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const steps = [];
      const act = async (...names) => {
        names.forEach((name) => t.listFocus.latest[name]());
        await t.settle();
        steps.push(t.listFocus.latest.index);
      };
      t.listFocus.mount({ size: 3, initial: 0 }, on);
      steps.push(t.listFocus.latest.index);
      await act('next');
      await act('next');
      await act('next');
      await act('previous');
      await act('previous');
      await act('reset');
      // Keys that come faster than the list is drawn each count.
      await act('next', 'next');
      // The list got shorter under the choice.
      t.listFocus.render({ size: 2 });
      await act('next');
      // The list is empty.
      await act('reset');
      t.listFocus.render({ size: 0 });
      await act('next');
      t.listFocus.render({ size: 3 });
      await act('previous');
      return steps;
    }, strict);
    assert.deepEqual(seen, [0, 1, 2, 0, 2, 1, 0, 2, 0, 0, 0, 2]);
  });

  await test(`going back never leaves the list without a chosen row (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      const steps = [];
      const back = async (...sizes) => {
        t.listFocus.latest.previous();
        await t.settle();
        steps.push(t.listFocus.latest.index);
        sizes.forEach((size) => t.listFocus.render({ size }));
      };
      // Nothing is listed yet, then the results come.
      t.listFocus.mount({ size: 0, initial: 0 }, on);
      await back();
      await back(5);
      await back(2);
      // The chosen row is gone: the last one there is.
      await back();
      await back();
      return steps;
    }, strict);
    assert.deepEqual(seen, [0, 0, 4, 1, 0]);
  });

  await test(`the list's functions stay the same while its length does (${mode})`, async () => {
    const seen = await page.evaluate(async (on) => {
      const t = window.hookTests;
      t.listFocus.mount({ size: 3, initial: 0 }, on);
      const before = t.listFocus.latest;
      before.next();
      await t.settle();
      const after = t.listFocus.latest;
      return ['next', 'previous', 'reset'].map((name) => before[name] === after[name]);
    }, strict);
    assert.deepEqual(seen, [true, true, true]);
  });
};

/** What waits: on a page whose clock the suite moves. */
const timedCases = async (page, strict, mode) => {
  const mount = (hook, props) =>
    page.evaluate(
      ({ name, given, on }) => {
        window.hookTests.clear();
        window.hookTests[name].mount(given, on);
      },
      { name: hook, given: props, on: strict }
    );
  const render = (hook, props) =>
    page.evaluate(({ name, given }) => window.hookTests[name].render(given), {
      name: hook,
      given: props,
    });
  /** Calls what the hook returned, once for each value, in one go. */
  const call = (hook, ...values) =>
    page.evaluate(
      ({ name, all }) => all.forEach((value) => window.hookTests[name].latest(value, 'more')),
      { name: hook, all: values }
    );
  /** What was heard since the last look, as `callback:value`. */
  const heard = () =>
    page.evaluate(() =>
      window.hookTests.heard
        .splice(0)
        .map(({ by, args }) => (args[1] === 'more' ? `${by}:${args[0]}` : `${by}:incomplete`))
    );
  const pass = (ms) => page.clock.runFor(ms);

  await test(`a debounced call runs once it was quiet, with the last values (${mode})`, async () => {
    await mount('debounce', { by: 'a', wait: 200 });
    await call('debounce', 1);
    await pass(150);
    await call('debounce', 2, 3);
    await pass(199);
    assert.deepEqual(await heard(), []);
    await pass(1);
    assert.deepEqual(await heard(), ['a:3']);
    await pass(1000);
    assert.deepEqual(await heard(), []);
    await call('debounce', 4);
    assert.deepEqual(await heard(), []);
    await pass(200);
    assert.deepEqual(await heard(), ['a:4']);
  });

  await test(`a debounced call outlives renders, and a new callback takes over (${mode})`, async () => {
    await mount('debounce', { by: 'a', wait: 200 });
    const same = await page.evaluate(() => {
      const { debounce } = window.hookTests;
      const before = debounce.latest;
      before(1, 'more');
      debounce.render();
      return debounce.latest === before;
    });
    assert.ok(same, 'the function changed though the callback and the wait did not');
    await pass(100);
    await render('debounce', { by: 'b' });
    await call('debounce', 2);
    await pass(1000);
    assert.deepEqual(await heard(), ['b:2']);
  });

  await test(`without options a debounced call still comes later, once (${mode})`, async () => {
    await mount('bareDebounce', { by: 'a' });
    await call('bareDebounce', 1, 2);
    assert.deepEqual(await heard(), []);
    await pass(5);
    assert.deepEqual(await heard(), ['a:2']);
  });

  await test(`a throttled call runs at once, then the last one each wait (${mode})`, async () => {
    await mount('throttle', { by: 'a', wait: 200, immediate: true });
    await call('throttle', 1, 2, 3);
    assert.deepEqual(await heard(), ['a:1']);
    await pass(100);
    // Another call does not put it off, unlike a debounced one.
    await call('throttle', 4);
    await pass(99);
    assert.deepEqual(await heard(), []);
    await pass(1);
    assert.deepEqual(await heard(), ['a:4']);
    await pass(1000);
    assert.deepEqual(await heard(), []);
    await call('throttle', 5);
    assert.deepEqual(await heard(), ['a:5']);
    await pass(200);
    await heard();
  });

  await test(`a throttled call keeps its pace over renders (${mode})`, async () => {
    await mount('throttle', { by: 'a', wait: 200, immediate: true });
    const same = await page.evaluate(() => {
      const { throttle } = window.hookTests;
      const before = throttle.latest;
      before(1, 'more');
      throttle.render();
      throttle.latest(2, 'more');
      return throttle.latest === before;
    });
    assert.ok(same, 'the function changed though the callback and the wait did not');
    assert.deepEqual(await heard(), ['a:1']);
    await pass(200);
    assert.deepEqual(await heard(), ['a:2']);
    // Its callback changes within a wait: the new one is not called early.
    await call('throttle', 3);
    await render('throttle', { by: 'b' });
    await call('throttle', 4);
    assert.deepEqual(await heard(), ['a:3']);
    await pass(200);
    const late = await heard();
    assert.equal(late.length, 1);
    assert.match(late[0], /:4$/);
  });

  await test(`a throttled callback that fails is called again (${mode})`, async () => {
    // Two calls that fail each time: at once, and at the end of the wait.
    const round = async () => {
      await assert.rejects(call('throttle', 1), /the callback failed/);
      const atOnce = await heard();
      await assert.rejects(pass(200), /the callback failed/);
      return [atOnce, await heard()];
    };
    await mount('throttle', { by: 'fails', wait: 200, immediate: true });
    assert.deepEqual(await round(), [['fails:1'], ['fails:1']]);
    assert.deepEqual(await round(), [['fails:1'], ['fails:1']]);
  });

  await test(`a call that still waits ends with the component (${mode})`, async () => {
    await mount('debounce', { by: 'a', wait: 200 });
    await call('debounce', 1);
    await page.evaluate(() => window.hookTests.debounce.unmount());
    await pass(1000);
    assert.deepEqual(await heard(), []);
    await mount('throttle', { by: 'a', wait: 200, immediate: true });
    await call('throttle', 1, 2);
    await page.evaluate(() => window.hookTests.throttle.unmount());
    await pass(1000);
    assert.deepEqual(await heard(), ['a:1']);
  });

  await test(`a toggle holds for a second and a half after the last press (${mode})`, async () => {
    await page.evaluate((on) => window.hookTests.toggle.mount({}, on), strict);
    const press = () =>
      page.evaluate(async () => {
        const [, trigger] = window.hookTests.toggle.latest;
        trigger();
        await window.hookTests.settle();
        const [value, now] = window.hookTests.toggle.latest;
        return { value, same: now === trigger };
      });
    const value = () =>
      page.evaluate(async () => {
        await window.hookTests.settle();
        return window.hookTests.toggle.latest[0];
      });
    assert.equal(await value(), false);
    assert.deepEqual(await press(), { value: true, same: true });
    await pass(1000);
    assert.deepEqual(await press(), { value: true, same: true });
    await pass(1499);
    assert.equal(await value(), true);
    await pass(1);
    assert.equal(await value(), false);
    await pass(5000);
    assert.equal(await value(), false);
    assert.deepEqual(await press(), { value: true, same: true });
    await page.evaluate(() => window.hookTests.toggle.unmount());
    await pass(5000);
  });
};

/** What the page and its window tell. */
const pageCases = async (page, strict, mode) => {
  await test(`the window's focus is told once for each change (${mode})`, async () => {
    const seen = await page.evaluate((on) => {
      const t = window.hookTests;
      let focused = true;
      document.hasFocus = () => focused;
      const told = () => t.heard.splice(0).map(({ by, args }) => `${by}:${args.join()}`);
      /** The events Chromium sends, in order, for what happens to the window. */
      const leave = (field) => {
        focused = false;
        field?.dispatchEvent(new FocusEvent('focusout', { bubbles: true }));
        window.dispatchEvent(new FocusEvent('blur'));
      };
      const back = (field) => {
        focused = true;
        window.dispatchEvent(new FocusEvent('focus'));
        field?.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
      };
      const first = document.getElementById('first');
      const second = document.getElementById('second');
      const steps = {};
      t.clear();
      t.focus.mount({ by: 'a' }, on);
      steps.mounted = told();
      leave(first);
      steps.left = told();
      back(first);
      steps.back = told();
      // With nothing in the page focused, the window alone says it.
      leave();
      steps.leftEmpty = told();
      back();
      steps.backEmpty = told();
      first.focus();
      second.focus();
      second.blur();
      steps.moved = told();
      // Focus in a frame of the page: the window blurs, the page has focus.
      window.dispatchEvent(new FocusEvent('blur'));
      steps.frame = told();
      t.focus.render({ by: 'b' });
      steps.otherCallback = told();
      leave();
      steps.heardByOther = told();
      // The focus was in a frame when the user went to another window: that
      // reaches only the frame. A new callback finds it gone, and the way back
      // is told, whatever says it.
      back();
      told();
      focused = false;
      t.focus.render({ by: 'a' });
      focused = true;
      document.dispatchEvent(new FocusEvent('focusin'));
      steps.backFromFrame = told();
      leave();
      told();
      t.focus.unmount();
      back();
      steps.unmounted = told();
      // Mounted while another window is in front.
      leave();
      t.focus.mount({ by: 'a' }, on);
      steps.mountedBehind = told();
      back();
      steps.cameForward = told();
      t.focus.unmount();
      return steps;
    }, strict);
    assert.deepEqual(seen, {
      mounted: [],
      left: ['a:false'],
      back: ['a:true'],
      leftEmpty: ['a:false'],
      backEmpty: ['a:true'],
      moved: [],
      frame: [],
      otherCallback: [],
      heardByOther: ['b:false'],
      backFromFrame: ['a:true'],
      unmounted: [],
      mountedBehind: [],
      cameForward: ['a:true'],
    });
  });

  await test(`a key pressed anywhere is told to the callback of now (${mode})`, async () => {
    const told = () =>
      page.evaluate(() =>
        window.hookTests.heard
          .splice(0)
          .map(({ by, args }) => `${by}:${args[0] instanceof KeyboardEvent && args[0].key}`)
      );
    await page.evaluate((on) => {
      window.hookTests.clear();
      window.hookTests.keyDown.mount({ by: 'a' }, on);
      document.getElementById('second').onkeydown = (event) => event.stopPropagation();
    }, strict);
    await page.keyboard.press('k');
    await page.focus('#first');
    await page.keyboard.press('ArrowUp');
    assert.deepEqual(await told(), ['a:k', 'a:ArrowUp']);
    await page.evaluate(() => window.hookTests.keyDown.render({ by: 'b' }));
    await page.keyboard.press('Tab');
    assert.deepEqual(await told(), ['b:Tab']);
    // A field that keeps a key to itself comes before the window.
    await page.focus('#second');
    await page.keyboard.press('x');
    assert.deepEqual(await told(), []);
    await page.evaluate(() => window.hookTests.keyDown.unmount());
    await page.focus('#first');
    await page.keyboard.press('y');
    assert.deepEqual(await told(), []);
  });

  const sizes = () =>
    page.evaluate(async () => {
      // Sizes are told with a frame: two of them, and what they started.
      for (let frame = 0; frame < 2; frame += 1) {
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
      }
      await window.hookTests.settle();
      return window.hookTests.heard
        .splice(0)
        .map(({ by, args }) => `${by}:${args[0]}x${args[1]}:${args[2]?.id || args[2]?.tagName}`);
    });
  const box = (style) =>
    page.evaluate((next) => Object.assign(document.getElementById('box').style, next), style);

  await test(`an element's size is told at first and at each change (${mode})`, async () => {
    await box({ display: 'block', width: '200px', height: '100px' });
    await page.evaluate((on) => {
      window.hookTests.clear();
      window.hookTests.size.mount({ of: 'box', by: 'a' }, on);
    }, strict);
    // With its padding, without its border.
    assert.deepEqual(await sizes(), ['a:210x110:box']);
    await box({ width: '300px' });
    assert.deepEqual(await sizes(), ['a:310x110:box']);
    await box({ height: '50px' });
    assert.deepEqual(await sizes(), ['a:310x60:box']);
    await page.evaluate(() => window.hookTests.size.render());
    assert.deepEqual(await sizes(), []);
    await box({ display: 'none' });
    assert.deepEqual(await sizes(), ['a:0x0:box']);
    await box({ display: 'block' });
    assert.deepEqual(await sizes(), ['a:310x60:box']);
    // Another callback hears the size as it is, and the last one nothing.
    await page.evaluate(() => window.hookTests.size.render({ by: 'b' }));
    assert.deepEqual(await sizes(), ['b:310x60:box']);
    await box({ width: '100px' });
    assert.deepEqual(await sizes(), ['b:110x60:box']);
    await page.evaluate(() => window.hookTests.size.unmount());
    await box({ width: '200px' });
    assert.deepEqual(await sizes(), []);
  });

  await test(`an element hidden from the start tells its size too (${mode})`, async () => {
    await box({ display: 'none', width: '200px', height: '100px' });
    await page.evaluate((on) => {
      window.hookTests.clear();
      window.hookTests.size.mount({ of: 'box', by: 'a' }, on);
    }, strict);
    assert.deepEqual(await sizes(), ['a:0x0:box']);
    await box({ display: 'block' });
    assert.deepEqual(await sizes(), ['a:210x110:box']);
    await page.evaluate(() => window.hookTests.size.unmount());
  });

  await test(`an element that is not there tells no size (${mode})`, async () => {
    await page.evaluate((on) => {
      window.hookTests.clear();
      window.hookTests.size.mount({ of: 'nowhere', by: 'a' }, on);
    }, strict);
    assert.deepEqual(await sizes(), []);
    await page.evaluate(() => window.hookTests.size.render({ of: 'box' }));
    assert.equal((await sizes()).length, 1);
    await page.evaluate(() => window.hookTests.size.unmount());
  });

  await test(`the screen follows the width of the page (${mode})`, async () => {
    const width = (px) =>
      page.evaluate((next) => {
        document.body.style.width = next;
      }, `${px}px`);
    const shown = async () => {
      await sizes();
      return page.evaluate(() => window.hookTests.screen.latest);
    };
    await width(700);
    const first = await page.evaluate((on) => {
      window.hookTests.screen.mount({}, on);
      return window.hookTests.screen.commits[0];
    }, strict);
    // Right in the first commit, before anything was measured later.
    assert.equal(first, 'Mobile');
    assert.equal(await shown(), 'Mobile');
    const steps = [];
    for (const px of [750, 751, 1124, 1125, 1124, 751, 750]) {
      await width(px);
      steps.push(await shown());
    }
    assert.deepEqual(steps, [
      'Mobile',
      'Tablet',
      'Tablet',
      'Desktop',
      'Tablet',
      'Tablet',
      'Mobile',
    ]);
    // A width of the same kind draws nothing again.
    const commits = () => page.evaluate(() => window.hookTests.screen.commits.length);
    const before = await commits();
    await width(500);
    await shown();
    assert.equal(await commits(), before);
    await page.evaluate(() => {
      window.hookTests.screen.unmount();
      document.body.style.width = '';
    });
  });

  await test(`the screen given by the app is read as it is, and must be given (${mode})`, async () => {
    const seen = await page.evaluate((on) => {
      const { screenContext } = window.hookTests;
      const read = () => screenContext.latest;
      const shown = [];
      screenContext.mount({ value: 'Tablet' }, on);
      shown.push(read());
      screenContext.render({ value: 'Mobile' });
      shown.push(read());
      screenContext.mount({}, on);
      return { shown, commits: screenContext.commits.length, failure: screenContext.failure };
    }, strict);
    assert.deepEqual(seen, {
      shown: ['Tablet', 'Mobile'],
      commits: 0,
      failure: 'Screen size not provided!',
    });
  });
};

/** What the backend's streams tell: each run on a page that has seen none. */
const backendCases = async (page, strict, mode) => {
  const ignored = () =>
    page.evaluate(async () => {
      const { ignoredUsers, settle } = window.hookTests;
      await settle();
      const { known, users } = ignoredUsers.latest;
      const alike = JSON.stringify(known[0]) === JSON.stringify(users);
      return { users, known: known[1], alike };
    });
  const until = async (read, expected) => {
    const deadline = Date.now() + 10_000;
    let last;
    do {
      last = await read();
      if (JSON.stringify(last) === JSON.stringify(expected)) return;
      await page.waitForTimeout(20);
    } while (Date.now() < deadline);
    assert.deepEqual(last, expected);
  };

  await test(`ignored users are none and not known until the list came (${mode})`, async () => {
    await page.evaluate((on) => {
      const t = window.hookTests;
      t.ignored.me.gap();
      t.ignoredUsers.mount({ account: '@me:example.org' }, on);
    }, strict);
    await page.waitForTimeout(100);
    assert.deepEqual(await ignored(), { users: [], known: false, alike: true });
    // An account that never ignored anyone has no list: that is known too.
    await page.evaluate(() => window.hookTests.ignored.me.resume());
    await until(ignored, { users: [], known: true, alike: true });
    await page.evaluate(() =>
      window.hookTests.ignored.me.set({
        ignored_users: { '@b:example.org': {}, '@a:example.org': { note: 1 } },
      })
    );
    await until(ignored, {
      users: ['@b:example.org', '@a:example.org'],
      known: true,
      alike: true,
    });
    const same = await page.evaluate(() => {
      const { ignoredUsers } = window.hookTests;
      const before = ignoredUsers.latest.users;
      ignoredUsers.render();
      return ignoredUsers.latest.users === before;
    });
    assert.ok(same, 'the list is another one though nothing changed');
    await page.evaluate(() => window.hookTests.ignored.me.set({}));
    await until(ignored, { users: [], known: true, alike: true });
  });

  await test(`ignored users are only what names a user (${mode})`, async () => {
    const set = (content) =>
      page.evaluate((next) => window.hookTests.ignored.me.set(next), content);
    await page.evaluate(
      (on) => window.hookTests.ignoredUsers.mount({ account: '@me:example.org' }, on),
      strict
    );
    for (const damaged of ['a text', ['@list:example.org'], 7, null]) {
      // A user before each, so that the damaged list is seen to arrive.
      await set({ ignored_users: { '@a:example.org': {} } });
      await until(ignored, { users: ['@a:example.org'], known: true, alike: true });
      await set({ ignored_users: damaged });
      await until(ignored, { users: [], known: true, alike: true });
    }
    // One damaged entry does not bring back the others' messages, and a user
    // stays ignored whatever is noted for them.
    await set({
      ignored_users: { note: {}, '@b:example.org': 'odd', '@odd one:odd.example': {} },
    });
    await until(ignored, {
      users: ['@b:example.org', '@odd one:odd.example'],
      known: true,
      alike: true,
    });
    await set({});
    await until(ignored, { users: [], known: true, alike: true });
  });

  await test(`ignored users are those of the account shown (${mode})`, async () => {
    await page.evaluate(
      (on) => window.hookTests.ignoredUsers.mount({ account: '@me:example.org' }, on),
      strict
    );
    await until(ignored, { users: [], known: true, alike: true });
    await page.evaluate(() =>
      window.hookTests.ignoredUsers.render({ account: '@other:example.org' })
    );
    await until(ignored, { users: ['@x:example.org'], known: true, alike: true });
    await page.evaluate(() => window.hookTests.ignoredUsers.unmount());
  });

  await test(`an ID or an alias names a room only when it is joined (${mode})`, async () => {
    const all = ['!plain:example.org', '!named:example.org', '!old:example.org'].concat([
      '!new:example.org',
      '!gone:example.org',
    ]);
    const joined = (room, allRooms) =>
      page.evaluate(
        (given) => {
          window.hookTests.joinedRoom.render(given);
          return window.hookTests.joinedRoom.latest ?? null;
        },
        { room, allRooms }
      );
    await page.evaluate(
      (on) => window.hookTests.joinedRoom.mount({ allRooms: [], room: '' }, on),
      strict
    );
    // The rooms arrive a moment after the page.
    await until(() => joined('#named:example.org', all), '!named:example.org');
    assert.equal(await joined('!plain:example.org', all), '!plain:example.org');
    assert.equal(await joined('!plain:example.org', []), null);
    assert.equal(await joined('!elsewhere:example.org', all), null);
    assert.equal(await joined('#named:example.org', ['!plain:example.org']), null);
    assert.equal(await joined('#elsewhere:example.org', all), null);
    assert.equal(await joined('', all), null);
    // A room that was replaced no longer answers to its address.
    assert.equal(await joined('#moved:example.org', all), '!new:example.org');
    assert.equal(await joined('#gone:example.org', all), null);
    // By its ID it is still the room it was.
    assert.equal(await joined('!gone:example.org', all), '!gone:example.org');
    // One joined meanwhile is found once the list has it.
    assert.equal(await joined('#later:example.org', all), null);
    await page.evaluate(() => {
      const { rooms } = window.hookTests;
      rooms.upsert({
        ...rooms.get('!plain:example.org'),
        roomId: '!later:example.org',
        canonicalAlias: '#later:example.org',
      });
    });
    await until(
      () => joined('#later:example.org', [...all, '!later:example.org']),
      '!later:example.org'
    );
    // Its address changes while it is shown, and nothing else does.
    await joined('#moved-later:example.org', [...all, '!later:example.org']);
    await page.evaluate(() => {
      const { rooms } = window.hookTests;
      rooms.upsert({
        ...rooms.get('!later:example.org'),
        canonicalAlias: '#moved-later:example.org',
      });
    });
    await until(
      () => page.evaluate(() => window.hookTests.joinedRoom.latest ?? null),
      '!later:example.org'
    );
    await page.evaluate(() => window.hookTests.joinedRoom.unmount());
  });
};

/** What counts as a phone's touch screen, by the browser and its screen. */
const phoneCases = async () => {
  const agents = {
    androidPhone:
      'Mozilla/5.0 (Linux; Android 16; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36',
    androidTablet:
      'Mozilla/5.0 (Linux; Android 16; Pixel Tablet) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    iPhone:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    iPad: 'Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
    windows:
      'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
    mac: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Safari/605.1.15',
    linux:
      'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36',
  };
  const small = [412, 915];
  /**
   * The browser, its screen, and whether that is a phone's.
   * @type {[string, number[], boolean][]}
   */
  const cases = [
    ['androidPhone', small, true],
    ['androidPhone', [915, 412], true],
    // A foldable, open: wide, but no longer than a phone.
    ['androidPhone', [674, 841], true],
    ['androidPhone', [841, 674], true],
    ['androidPhone', [599, 1400], true],
    ['androidPhone', [1400, 599], true],
    ['androidPhone', [600, 919], true],
    ['androidPhone', [600, 920], false],
    ['androidTablet', [800, 1280], false],
    ['androidTablet', [1280, 800], false],
    ['androidTablet', small, true],
    ['iPhone', [390, 844], true],
    ['iPad', [820, 1180], false],
    ['iPad', [744, 1133], false],
    // A computer's screen is never a phone's, however small.
    ['windows', small, false],
    ['mac', small, false],
    ['linux', small, false],
  ];
  await Promise.all(
    Object.entries(agents).map(async ([name, userAgent]) => {
      for (const [, [width, height], phone] of cases.filter(([agent]) => agent === name)) {
        const page = await open({
          userAgent,
          screen: { width, height },
          // The window is not the screen: a keyboard or a split makes it smaller.
          viewport: { width: 320, height: 300 },
        });
        await test(`${name} at ${width} x ${height}`, async () => {
          assert.equal(await page.evaluate(() => window.hookTests.isPhoneTouchScreen()), phone);
        });
        await page.context().close();
      }
    })
  );
};

const run = async (strict) => {
  const mode = strict ? 'strict' : 'plain';
  await Promise.all([
    (async () => {
      const page = await open();
      await asyncCases(page, strict, mode);
      await listCases(page, strict, mode);
      await page.context().close();
    })(),
    (async () => {
      const page = await open({}, async (fresh) => {
        await fresh.clock.install({ time: 0 });
      });
      await page.clock.pauseAt(60_000);
      await timedCases(page, strict, mode);
      await page.context().close();
    })(),
    (async () => {
      const page = await open();
      await pageCases(page, strict, mode);
      await page.context().close();
    })(),
    (async () => {
      const page = await open();
      await backendCases(page, strict, mode);
      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      await page.context().close();
    })(),
  ]);
};

try {
  await Promise.all([run(false), run(true), phoneCases()]);
  assert.deepEqual(errors, []);
  assert.deepEqual(failed, []);
  console.log(`hooks: all ${passed} passed`);
} finally {
  await browser.close();
}
