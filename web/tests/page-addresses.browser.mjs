// What each address of the app shows, in the app's own router and layouts
// (`client-pages.harness.tsx`): on a phone an address opens either a list or a
// page over a list, never a page behind an empty list that cannot be closed,
// however it was reached (from the app, from outside, by a reload). Checked by
// what is on top at a point and by presses, in a phone's browser, with the
// user agent and the insets of the Android app, in a narrow window, and in the
// wide layouts.
import assert from 'node:assert/strict';
import { openHarnessBrowser } from './support/harnessBrowser.mjs';

const browser = await openHarnessBrowser(process.env.CLIENT_PAGES_TEST_BROWSER ?? 'msedge');
const base = process.env.CLIENT_PAGES_TEST_URL ?? 'http://127.0.0.1:8099';
const ANDROID =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/140.0.0.0 Mobile Safari/537.36';

const VIEWS = [
  { name: 'phone', width: 390, phone: true, touch: true },
  { name: 'Android phone', width: 390, phone: true, touch: true, userAgent: ANDROID },
  { name: 'narrow desktop window', width: 390, phone: true },
  { name: 'tablet', width: 820, touch: true },
  { name: 'desktop', width: 1280 },
];

/** Addresses of a list, and what a press on it reaches. */
const LISTS = [
  ['/home/', 'Lounge'],
  ['/home', 'Lounge'],
  // Direct was a list of its own once, and leads to Home.
  ['/direct/', 'Lounge'],
  ['/!harbor:example.org/', 'Dock'],
  ['/!harbor:example.org', 'Dock'],
];

/** Addresses of a page, and a text on it. */
const PAGES = [
  // Spaces the account is not in, by ID and by address, and with a server to
  // reach it through, as a link brings them.
  ['/!elsewhere:example.org/', '!elsewhere:example.org'],
  ['/%23elsewhere:example.org/', '#elsewhere:example.org'],
  ['/!elsewhere:example.org/?viaServers=example.org', '!elsewhere:example.org'],
  // No addresses of the app, or of parts that open over a page: the router
  // takes each for a space.
  ['/search', 'search'],
  ['/join', 'join'],
  ['/settings', 'settings'],
  ['/space-settings/', 'space-settings'],
  ['/home/search/', 'Message Search'],
  ['/home/notifications/', 'Notifications'],
  ['/home/invites/', 'Invites'],
  ['/home/new-chat/', 'New chat'],
  ['/inbox/', 'Notifications'],
  ['/inbox/invites/', 'Invites'],
  ['/direct/create/', 'New chat'],
  // The bare one leads on to the account's own server.
  ['/explore/', 'No public rooms'],
  ['/explore/example.org/', 'No public rooms'],
  ['/explore/featured/', 'No rooms found'],
  ['/!harbor:example.org/lobby/', 'Harbor'],
  ['/!harbor:example.org/search/', 'Message Search'],
  ['/home/!lounge:example.org/', 'Welcome to Lounge'],
  ['/!harbor:example.org/!dock:example.org/', 'Welcome to Dock'],
];

/** Addresses that open the box for something new over Home, and its name. */
const BOXES = [
  ['/create', 'Create a space'],
  ['/create/', 'Create a space'],
  ['/home/create/', 'Create a room'],
];

/** Runs `check` until it holds, or fails with what it last said. */
const eventually = async (check) => {
  // On a busy machine Firefox takes seconds for one step back in the history.
  const until = Date.now() + 20_000;
  for (;;) {
    try {
      // eslint-disable-next-line no-await-in-loop
      return await check();
    } catch (error) {
      if (Date.now() > until) throw error;
    }
    // eslint-disable-next-line no-await-in-loop
    await new Promise((resolve) => {
      setTimeout(resolve, 50);
    });
  }
};

/** One of the locator's elements is what is seen, and what a press reaches. */
const pressable = (locator, why) =>
  eventually(async () => {
    const seen = await locator.evaluateAll((elements) =>
      elements.some((element) => {
        const { left, top, width, height } = element.getBoundingClientRect();
        const hit = document.elementFromPoint(left + width / 2, top + height / 2);
        return width > 0 && !!hit && (element === hit || element.contains(hit));
      })
    );
    assert.ok(seen, `${why}: seen and in reach`);
  });

/** Which layer of the phone's layout is on top at a point. */
const layerAt = (page, x, y) =>
  page.evaluate(
    ([left, top]) => {
      const element = document.elementFromPoint(left, top);
      if (element?.getAttribute('aria-label') === 'Close navigation') return 'strip';
      if (element?.closest('[data-testid="client-content"]')) return 'page';
      return element?.closest('[data-testid="client-layout"]') ? 'list' : 'nothing';
    },
    [x, y]
  );

/** The page fills the phone, from edge to edge. */
const pageInFront = (page, why) =>
  eventually(async () => {
    const { width, height } = page.viewportSize();
    const layers = await Promise.all([
      layerAt(page, 4, height / 2),
      layerAt(page, width / 2, height / 2),
      layerAt(page, width - 4, height / 2),
    ]);
    assert.deepEqual(layers, ['page', 'page', 'page'], `${why}: the page is in front`);
  });

/** The list is open: over a page, the strip leads back to it. */
const listInFront = (page, why) =>
  eventually(async () => {
    const { height } = page.viewportSize();
    assert.equal(await layerAt(page, 200, height / 2), 'list', `${why}: the list is in front`);
  });

const open = async ({ width, height = 844, touch = false, userAgent = '' }, path) => {
  const context = await browser.newContext({
    viewport: { width, height },
    hasTouch: touch,
    ...(userAgent ? { userAgent } : {}),
  });
  const page = await context.newPage();
  const errors = [];
  page.on('pageerror', (error) => errors.push(error.message));
  await page.goto(`${base}/tests/client-pages.html${path === undefined ? '' : `#${path}`}`);
  return {
    page,
    done: async () => {
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => window.mockBackend.unhandled()), []);
      await context.close();
    },
  };
};

/** A press where the element is, on whatever is on top there. */
const press = async (page, view, locator) => {
  await locator.waitFor();
  // Once a sheet or the page no longer slides.
  const at = await locator.evaluate(
    (element) =>
      new Promise((resolve) => {
        const place = () => {
          const { left, top, width, height } = element.getBoundingClientRect();
          return [left + width / 2, top + height / 2];
        };
        let last = place();
        let still = 0;
        const look = () => {
          const now = place();
          still = now.join() === last.join() ? still + 1 : 0;
          last = now;
          if (still > 5) resolve(now);
          else requestAnimationFrame(look);
        };
        look();
      })
  );
  if (view.touch) await page.touchscreen.tap(...at);
  else await page.mouse.click(...at);
};
const back = (page) => page.getByRole('button', { name: 'Back', exact: true });
const lounge = (page) => page.getByRole('link', { name: 'Lounge' });
const box = (page, name) => page.getByRole('dialog', { name });
const spaceName = (page) => box(page, 'Create a space').locator('[data-create-name]');

/** The address, opened from outside and loaded again there. */
const checkAddress = async (view, path, text, isList) => {
  const { page, done } = await open(view, path);
  const check = async (why) => {
    const what = `${view.name}, ${path}${why}`;
    await pressable(page.getByText(text, { exact: !isList }), what);
    if (!view.phone) return;
    if (isList) await listInFront(page, what);
    else await pageInFront(page, what);
  };
  await check('');
  await page.reload();
  await check(', loaded again');
  await done();
};

/** Started without any address, as the apps are: Back from the first page leaves the app. */
const checkBareStart = async (view) => {
  const { page, done } = await open(view, undefined);
  await pressable(page.getByText('Lounge'), `${view.name}, no address`);
  assert.equal(await page.evaluate(() => window.location.hash), '#/home/');
  assert.equal(await page.evaluate(() => window.history.state.idx), 0, `${view.name}: first step`);
  await done();
};

/** The box of the address over Home, which is what stays once it is closed. */
const checkBox = async (view, path, name) => {
  const why = (what) => `${view.name}, ${path}, ${what}`;
  const { page, done } = await open(view, path);
  await pressable(box(page, name).locator('[data-create-name]'), why('the box'));
  await eventually(async () => {
    const { hash } = new URL(page.url());
    assert.ok(hash.startsWith('#/home/'), why(`over Home, not ${hash}`));
  });
  await page.keyboard.press('Escape');
  await box(page, name).waitFor({ state: 'detached' });
  await pressable(lounge(page), why('Home once it is closed'));
  if (view.phone) await listInFront(page, why('Home once it is closed'));
  await done();
};

/** "+" and Create Space, and the ways to close the box again. */
const checkCreate = async (view) => {
  const why = (what) => `${view.name}, Create Space, ${what}`;
  const { page, done } = await open(view, '/home/');
  const openForm = async (what) => {
    await press(page, view, page.getByTestId('create-tab'));
    await press(page, view, page.getByText('Create Space', { exact: true }).last());
    await pressable(spaceName(page), why(what));
  };
  const closed = async (what) => {
    await box(page, 'Create a space').waitFor({ state: 'detached' });
    await pressable(lounge(page), why(what));
    if (view.phone) await listInFront(page, why(what));
  };

  await pressable(lounge(page), why('Home first'));
  await openForm('from "+"');
  await press(page, view, spaceName(page));
  await page.keyboard.type('Garden');
  assert.equal(await spaceName(page).inputValue(), 'Garden', why('the name is typed'));

  // Back closes the box and nothing else; in a wide window with a mouse no
  // dialog of the app takes Back, and the box has a button of its own.
  if (view.userAgent) {
    assert.equal(await page.evaluate(() => window.clientPages.systemBack()), true);
  } else if (view.phone || view.touch) await page.goBack();
  else await press(page, view, box(page, 'Create a space').getByRole('button', { name: 'Cancel' }));
  await closed('Home once it is closed');
  await openForm('once more');
  assert.equal(await spaceName(page).inputValue(), '', why('it begins anew'));
  await page.keyboard.press('Escape');
  await closed('Home after Escape');
  await done();
};

/** A name being typed outlives a window that crosses a phone's width. */
const checkCreateResized = async () => {
  const { page, done } = await open({ width: 1280 }, '/create');
  await spaceName(page).fill('Garden');
  for (const width of [390, 820, 390, 1280]) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width, height: 844 });
    // eslint-disable-next-line no-await-in-loop
    await pressable(spaceName(page), `Create Space at ${width}`);
    // eslint-disable-next-line no-await-in-loop
    assert.equal(await spaceName(page).inputValue(), 'Garden', `the name typed, at ${width}`);
  }
  await done();
};

/**
 * A page of no list stands alone beside the rail of a wide window, from its
 * edge to the window's, and has Home's list behind it on a phone alone, also
 * where the window became one or the other.
 */
const checkNoListBeside = async () => {
  const path = '/!elsewhere:example.org/';
  const { page, done } = await open({ width: 1000 }, path);
  for (const width of [1000, 600, 1000]) {
    // eslint-disable-next-line no-await-in-loop
    await page.setViewportSize({ width, height: 844 });
    const phone = width === 600;
    const why = `${path} at ${width}`;
    // eslint-disable-next-line no-await-in-loop
    await eventually(async () => {
      assert.equal(await lounge(page).count(), phone ? 1 : 0, `${why}: Home's list`);
      // What is on top right beside the rail, and at the window's edge, is
      // what the page's own control stands in.
      const own = page.getByText('Join', { exact: true }).first();
      const reaches = await own.evaluate((control, narrow) => {
        const rail = document.querySelector('[data-testid="client-rail"]').getBoundingClientRect();
        return [narrow ? 2 : rail.right + 2, window.innerWidth - 2].map((x) =>
          document.elementFromPoint(x, window.innerHeight - 100).contains(control)
        );
      }, phone);
      assert.deepEqual(reaches, [true, true], `${why}: the page from edge to edge`);
    });
  }
  await done();
};

/** A place opened from elsewhere, as by a notification, is not hidden behind the box. */
const checkCreateLeft = async (view) => {
  const { page, done } = await open(view, '/create');
  await pressable(spaceName(page), `${view.name}, the box`);
  await page.evaluate(() => {
    window.location.hash = '#/home/!lounge:example.org/';
  });
  await box(page, 'Create a space').waitFor({ state: 'detached' });
  await pressable(page.getByText('Welcome to Lounge', { exact: true }), `${view.name}, the room`);
  if (view.phone) await pageInFront(page, `${view.name}, the room`);
  await eventually(async () => {
    const { hash } = new URL(page.url());
    assert.ok(decodeURIComponent(hash).includes('!lounge'), `${view.name}, still ${hash}`);
  });
  await done();
};

/** The Android app opened at an address of the box: Back closes it, then leaves. */
const checkSystemBackOfBox = async () => {
  const { page, done } = await open(VIEWS[1], '/create');
  const systemBack = () => page.evaluate(() => window.clientPages.systemBack());
  await pressable(spaceName(page), 'the app opened at /create');
  assert.equal(await systemBack(), true, 'Back at /create stays in the app');
  await box(page, 'Create a space').waitFor({ state: 'detached' });
  await listInFront(page, 'after Back at /create');
  assert.equal(await systemBack(), false, 'Back on the list leaves the app');
  await done();
};

/** "+" and Join with Address, for a space the account is not in yet. */
const checkJoin = async (view) => {
  const why = (what) => `${view.name}, a space to join, ${what}`;
  const { page, done } = await open(view, '/home/');
  await press(page, view, page.getByTestId('create-tab'));
  await press(page, view, page.getByText('Join with an address', { exact: true }));
  const address = page.locator('input[name="addressInput"]');
  await pressable(address, why('the address field'));
  await address.fill('!elsewhere:example.org');
  await page.keyboard.press('Enter');
  const join = page.getByRole('button', { name: 'Join', exact: true });
  await pressable(join, why('the way in'));

  if (view.phone) {
    await pageInFront(page, why('the way in'));
    await press(page, view, back(page));
    await listInFront(page, why('Back opens the list'));
    await pressable(lounge(page), why('the list has rooms'));
    const { width, height } = page.viewportSize();
    await eventually(async () =>
      assert.equal(await layerAt(page, width - 20, height / 2), 'strip', why('the strip'))
    );
    await page.mouse.click(width - 20, height / 2);
    await pageInFront(page, why('after the strip was pressed'));
  }

  // Joined, the same address is the space's: its list, on a phone.
  await page.evaluate(() => window.clientPages.joinSpace('!elsewhere:example.org'));
  await pressable(page.getByText('Joined Later', { exact: true }), why('joined'));
  if (view.phone) await listInFront(page, why('joined'));
  await join.waitFor({ state: 'detached' });
  await done();
};

/** The Android app opened at a page: Back leads to the list, then out of it. */
const checkSystemBack = async (path) => {
  const { page, done } = await open(VIEWS[1], path);
  const systemBack = () => page.evaluate(() => window.clientPages.systemBack());
  await pageInFront(page, `the app opened at ${path}`);
  assert.equal(await systemBack(), true, `Back at ${path} stays in the app`);
  await listInFront(page, `after Back at ${path}`);
  await pressable(lounge(page), `the list after Back at ${path}`);
  assert.equal(await systemBack(), false, `Back on the list over ${path} leaves the app`);
  await done();
};

/**
 * Runs the checks a few at a time, each in a browser context of its own, and
 * fails with every one that failed: one address says little about another.
 */
const runAll = async (checks) => {
  const waiting = [...checks];
  const failures = [];
  const worker = async () => {
    for (let check = waiting.shift(); check; check = waiting.shift()) {
      // eslint-disable-next-line no-await-in-loop
      await check().catch((error) => failures.push(error.message));
    }
  };
  await Promise.all(Array.from({ length: 6 }, worker));
  assert.equal(failures.length, 0, failures.join('\n\n'));
};

try {
  await runAll([
    ...VIEWS.map((view) => () => checkCreate(view)),
    ...VIEWS.map((view) => () => checkJoin(view)),
    ...VIEWS.map((view) => () => checkCreateLeft(view)),
    ...VIEWS.map((view) => () => checkBareStart(view)),
    checkCreateResized,
    checkNoListBeside,
    checkSystemBackOfBox,
    () => checkSystemBack('/!elsewhere:example.org/'),
    // A narrow window has the phone's layout, which the phones go through.
    ...VIEWS.filter(({ phone, touch }) => touch || !phone).flatMap((view) => [
      ...LISTS.map(
        ([path, text]) =>
          () =>
            checkAddress(view, path, text, true)
      ),
      ...PAGES.map(
        ([path, text]) =>
          () =>
            checkAddress(view, path, text, false)
      ),
      ...BOXES.map(
        ([path, name]) =>
          () =>
            checkBox(view, path, name)
      ),
    ]),
  ]);
  console.log('Every address shows its list or its page, in front and in reach.');
} finally {
  await browser.close();
}
