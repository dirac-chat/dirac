// Where an address leads and what the page keeps of it, in the whole app on
// the mock backend: links to a room or a message from outside, addresses of
// old, wrong ones, Back and Forward, a reload, another tab, and a link that
// is opened before one has signed in.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

/** The address the app is on, as a person reads it. */
const address = (page) => decodeURIComponent(new URL(page.url()).hash.slice(1)).replace(/\/$/, '');

/** Follows a link into the app that is open, as a click elsewhere on the page. */
const follow = (page, path) =>
  page.evaluate((to) => {
    window.location.hash = `#${to}`;
  }, path);

/** Signs in on the page that asks for it. */
const signIn = async (page) => {
  await page.locator('input[name="usernameInput"]').fill('robin');
  await page.locator('input[name="passwordInput"]').fill('a password');
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();
};

const FILE = { file: 'shell' };
const ORG = 'example.org';

await mainViewSuite((check) => {
  /** The room that is open, by its name above the messages. */
  const opened = (view, name) => eventually(() => view.title.innerText(), name, 'the open room');

  /** A link, the room it opens, a message seen there, and the address after that. */
  const LINKS = [
    // By its ID as by its address; the address stays as it was given.
    ['/home/!harbor:example.org/', 'Harbor Plans', 'See you at the pier'],
    ['/home/%23harbor:example.org/', 'Harbor Plans', 'See you at the pier'],
    // One in a space, which the link did not know.
    ['/home/!looms:example.org/', 'Looms', 'The warp is set', `/!guild:${ORG}/!looms:${ORG}`],
    ['/!guild:example.org/!looms:example.org/', 'Looms', 'The warp is set'],
    // A message far up.
    ['/home/!trail:example.org/$note-40/', 'Trail Notes', 'Trail note 40'],
    // Direct messages were a section of their own once.
    ['/direct/!ada:example.org/', 'Ada Quill', 'Hello Robin', `/home/!ada:${ORG}`],
    ['/direct/!ada:example.org/$hello/', 'Ada Quill', 'Hello Robin', `/home/!ada:${ORG}/$hello`],
  ];
  const leads = async (view) => {
    const { page } = view;
    for (const [path, room, message, after] of LINKS) {
      await follow(page, path);
      await opened(view, room);
      await view.sees(view.message(message), `${message}, by ${path}`);
      assert.equal(address(page), after ?? decodeURIComponent(path).replace(/\/$/, ''));
    }
  };
  check('a link leads to the room or message it names', FILE, leads);
  check('a link leads there on a phone', { ...FILE, phone: true }, leads);

  const toBeans = { ...FILE, at: '/home/!garden:example.org/$beans/' };
  check('a link that is opened in a new page', toBeans, async (view) => {
    await opened(view, 'Garden Club');
    await view.sees(view.message('Beans go in first'));
    await view.page.reload();
    await view.sees(view.message('Beans go in first'));
    assert.equal(address(view.page), '/home/!garden:example.org/$beans');
  });

  check('a message that is not there opens its room and says so', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await follow(page, '/home/!harbor:example.org/$nothing/');
    await opened(view, 'Harbor Plans');
    await view.sees(page.getByText('The message could not be found.'));
    await view.sees(view.message('See you at the pier'), 'the newest messages');
    await eventually(() => address(page), '/home/#harbor:example.org');
  });

  check('a room one is not in offers to join it, beside the list', FILE, async (view) => {
    const { page } = view;
    await follow(page, '/home/!elsewhere:example.org/?viaServers=example.org');
    await view.sees(page.getByText('!elsewhere:example.org').first());
    await view.sees(view.button('Join'));
    await view.sees(view.link('Attic'), 'the list stays');
  });

  check('an address no page has leads back', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await follow(page, '/no/such/page/at/all/');
    await view.sees(page.getByText('Page not found'));
    await page.goBack();
    await view.sees(view.message('Boxes are upstairs'));
    // It looks like the rest of Dirac, and one gets out also without Back.
    await page.goForward();
    await view.sees(page.getByRole('img', { name: 'Dirac logo' }));
    await view.button('Go to Home').click();
    await view.sees(view.link('Attic'));
    assert.equal(address(page), '/home');
    await page.goBack();
    await view.sees(view.message('Boxes are upstairs'));
  });

  check('Back and Forward go from room to room', FILE, async (view) => {
    const { page } = view;
    const rooms = [
      ['Attic', 'Boxes are upstairs'],
      ['Harbor Plans', 'See you at the pier'],
      ['Notices', 'Gates close at six'],
    ];
    for (const [room, message] of rooms) {
      await view.openRoom(room);
      await view.sees(view.message(message));
    }
    // The room that is open, pressed again, is no step of its own.
    await view.openRoom('Notices');
    await view.openRoom('Notices');
    for (const [room, message] of rooms.slice(0, 2).reverse()) {
      await page.goBack();
      await opened(view, room);
      await view.sees(view.message(message));
    }
    await page.goBack();
    await view.sees(page.getByText('Recent', { exact: true }), 'the start page');
    for (const [room] of rooms) {
      await page.goForward();
      await opened(view, room);
    }
  });

  check('what is open, pressed on the rail, is no step of its own', FILE, async (view) => {
    const { page } = view;
    const home = page.getByRole('button', { name: /^Robin Vale: Home/ });
    const guild = page.getByRole('button', { name: /^Makers Guild/ });
    await view.openRoom('Attic');
    await opened(view, 'Attic');
    await home.click();
    await home.click();
    await guild.click();
    await view.link('Looms').click();
    await opened(view, 'Looms');
    await guild.click();
    await guild.click();
    await page.goBack();
    await eventually(() => address(page), '/!guild:example.org/lobby', 'the page of the space');
    await page.goBack();
    await opened(view, 'Attic');
    await page.goBack();
    await view.sees(page.getByText('Recent', { exact: true }), 'the start page');
  });

  check('a reload shows the same room, with what was typed in it', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('See you at the pier'));
    await view.composer.click();
    await page.keyboard.type('Half a sentence');
    // Kept a moment after the last key.
    await page.waitForTimeout(500);
    await page.reload();
    await opened(view, 'Harbor Plans');
    await eventually(async () => (await view.composer.innerText()).trim(), 'Half a sentence');
    await page.goBack();
    await view.sees(page.getByText('Recent', { exact: true }), 'Back goes on after a reload');
  });

  check('the bare address opens where one was last', FILE, async (view) => {
    const { page, context } = view;
    await view.openRoom('Notices');
    await opened(view, 'Notices');
    const tab = await context.newPage();
    await tab.goto(`${page.url().split('#')[0]}#/`);
    await eventually(() => tab.getByTestId('room-title').innerText(), 'Notices');
    // Each tab stays where it is.
    await tab.getByRole('link', { name: 'Attic', exact: true }).click();
    await eventually(() => tab.getByTestId('room-title').innerText(), 'Attic');
    await page.reload();
    await opened(view, 'Notices');
    await tab.close();
  });

  for (const [what, path, room, message] of [
    ['a message', '/home/!garden:example.org/$beans/', 'Garden Club', 'Beans go in first'],
    ['a room of a space', '/!guild:example.org/!looms:example.org/', 'Looms', 'The warp is set'],
  ]) {
    check(
      `a link to ${what} waits for the sign-in`,
      { ...FILE, query: '?signedOut', at: path },
      async (view) => {
        const { page } = view;
        await view.sees(page.getByRole('button', { name: 'Sign In', exact: true }));
        assert.equal(address(page), '/login/example.org');
        assert.equal(await page.title(), 'Dirac');
        await signIn(page);
        await opened(view, room);
        await view.sees(view.message(message));
        assert.equal(address(page), decodeURIComponent(path).replace(/\/$/, ''));
      }
    );
  }

  const signedOut = { ...FILE, query: '?signedOut', at: '/login/' };
  check('signing in without a link opens Home', signedOut, async (view) => {
    const { page } = view;
    await signIn(page);
    await view.sees(view.link('Attic'));
    await eventually(() => address(page), '/home');
    // Once signed in, the page of the sign-in leads Home.
    await follow(page, '/login/example.org/');
    await eventually(() => address(page), '/home');
    await view.sees(view.link('Attic'));
  });

  // The page's file stands before the `#` here, as in `/index.html#/`.
  check('signing in from the bare address opens Home', { ...signedOut, at: '/' }, async (view) => {
    const { page } = view;
    await signIn(page);
    await view.sees(view.link('Attic'));
    await eventually(() => address(page), '/home');
  });

  check('the performance probe runs where its flag is set', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    assert.equal(await page.evaluate(() => '__diracPerf' in window), false);
    await page.evaluate(() => localStorage.setItem('dirac_perf', '1'));
    await page.reload();
    await view.sees(view.message('Boxes are upstairs'));
    const context = () =>
      page.evaluate(() => /** @type {any} */ (window).__diracPerf?.context() ?? {});
    await eventually(async () => (await context()).outbox, 0);
    const { room, direct } = await context();
    assert.deepEqual([typeof room, direct], ['string', false]);
    assert.doesNotMatch(room, /attic/, 'by its hash alone');
  });

  check('the window made narrow and wide again keeps the room as it is', FILE, async (view) => {
    const { page } = view;
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.composer.click();
    await page.keyboard.type('Half a sentence');
    await view.wheel(-900);
    const before = await view.settled('Trail note');
    const [first] = before;
    await page.evaluate(() => {
      const timeline = document.querySelector('[data-testid="timeline"]');
      Object.assign(window, { sameTimeline: () => timeline?.isConnected });
    });
    for (const width of [1000, 600, 1280]) {
      await page.setViewportSize({ width, height: 800 });
      await page.waitForTimeout(300);
      assert.ok(await page.evaluate(() => /** @type {any} */ (window).sameTimeline()), `${width}`);
    }
    assert.equal((await view.settled('Trail note'))[0].text, first.text);
    assert.equal((await view.composer.innerText()).trim(), 'Half a sentence');
  });
});
