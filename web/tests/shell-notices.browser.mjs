// What the page tells the person when they do not look at it, in the whole
// app on the mock backend: the browser's notifications and their sounds, what
// a click on one opens, when nothing is told, and the mark on the tab's icon.
// The browser's own notifications and sounds are replaced by recorders
// (`support/noticed.mjs`).

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import {
  everNoticed,
  heard,
  noticed,
  noticedByWorker,
  press,
  pressByWorker,
  recordNotices,
} from './support/noticed.mjs';
import { pressSettled, settled } from './support/pressAsItComes.mjs';

const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const LOOMS = '!looms:example.org';
const ADA = '!ada:example.org';
const MILL = '!mill:example.net';
const WREN = '@wren:example.net';

/** Another account of the person's, in a room of its own. */
const wren = [
  'addAccount',
  { account: WREN, displayName: 'Wren Vale', rooms: [{ roomId: MILL, name: 'Mill Lane' }] },
];

const RAIN = { roomId: GARDEN, eventId: '$rain', text: 'Rain is due tonight' };
const TIDES = { roomId: HARBOR, eventId: '$tides', text: 'High tide is at noon' };

const REED = '!reed:example.net';
const FINCH = '@finch:example.net';
/** And a third. */
const finch = [
  'addAccount',
  { account: FINCH, displayName: 'Finch', rooms: [{ roomId: REED, name: 'Reed Bank' }] },
];

/** Calls `window.shell`: what happens to the account from outside. */
const shell = (page, method, ...args) =>
  page.evaluate(({ name, given }) => window.shell[name](...given), { name: method, given: args });

/** The address the app is on, as a person reads it. */
const address = (page) => decodeURIComponent(new URL(page.url()).hash.slice(1)).replace(/\/$/, '');

/** Long enough for a tab that nobody looks at to have told what it was given. */
const SETTLED = 1500;
/** Messages that come sooner after one another ring once. */
const RING = 1100;

/** Waits until every room is listed; from then on the person is elsewhere. */
const away = async (view, page = view.page) => {
  await page.getByRole('link', { name: 'Attic', exact: true }).waitFor();
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event('blur'));
  });
};

await mainViewSuite((define) => {
  const check = (name, options, run) =>
    define(
      name,
      {
        file: 'shell',
        ...options,
        before: (view) => recordNotices(view.context, options.browser),
      },
      run
    );

  check('a message says its room, who wrote it and what', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', RAIN);
    await eventually(() => noticed(page), ['Garden Club: Ada Quill: Rain is due tonight']);
    assert.deepEqual(await heard(page), ['message']);
    // In a direct chat the title says who it is.
    await page.waitForTimeout(RING);
    await shell(page, 'tell', { roomId: ADA, eventId: '$hello', text: 'Hello Robin' });
    await eventually(() => noticed(page), ['Ada Quill: Hello Robin']);
    // One that the rules give no sound.
    await shell(page, 'tell', { ...TIDES, sound: false });
    await eventually(() => noticed(page), ['Harbor Plans: Ada Quill: High tide is at noon']);
    assert.deepEqual(await heard(page), ['message', 'message']);
  });

  check('a click opens the message where its room is', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', { ...TIDES });
    await eventually(async () => (await noticed(page)).length, 1);
    await press(page, 'Harbor Plans');
    await view.sees(view.message('High tide is at noon'));
    await eventually(() => view.title.innerText(), 'Harbor Plans');
    assert.equal(address(page), '/home/#harbor:example.org/$tides');
    assert.deepEqual(await noticed(page), [], 'it is gone');
    // A room of a space opens in it.
    await shell(page, 'tell', { roomId: LOOMS, eventId: '$warp', text: 'The warp is set' });
    await eventually(async () => (await noticed(page)).length, 1);
    await press(page, 'Looms');
    await eventually(() => view.title.innerText(), 'Looms');
    assert.equal(address(page), '/!guild:example.org/!looms:example.org/$warp');
    await page.goBack();
    await eventually(() => view.title.innerText(), 'Harbor Plans');
  });

  const three = { world: [wren, finch] };
  check('a click that leads to another ended account asks anew', three, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', { roomId: REED, eventId: '$nest', text: 'A nest' }, FINCH);
    await eventually(async () => (await noticed(page)).length, 1);
    // The click is on its way as that session ends.
    await page.evaluate(() => {
      const [notice] = window.testNotifications;
      Object.assign(window, { clickLate: () => notice.onclick(new Event('click')) });
    });
    await shell(page, 'unsent', true);
    await shell(page, 'sessionEnded', WREN);
    await shell(page, 'sessionEnded', FINCH);
    const card = (account) => page.getByRole('dialog', { name: account, exact: true });
    const remove = { name: 'Remove from This Device' };
    const question = page.getByTestId('settings-question');
    await page.getByRole('button', { name: /^Wren Vale: Home/ }).click();
    await pressSettled(card(WREN).getByRole('button', remove));
    await question.waitFor();
    await page.evaluate(() => Reflect.get(window, 'clickLate')());
    await card(FINCH).waitFor();
    await settled(page);
    assert.equal(await question.count(), 0, 'what was asked of the first');
    await pressSettled(card(FINCH).getByRole('button', remove));
    await pressSettled(question.getByRole('button', remove));
    await card(FINCH).waitFor({ state: 'detached' });
    const removed = await view.asked('accounts.remove');
    assert.deepEqual(
      removed.map(({ account }) => account),
      ['pending:slot-3']
    );
  });

  check('on a phone a click opens the room over the list', { phone: true }, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', TIDES);
    await eventually(async () => (await noticed(page)).length, 1);
    await press(page, 'Harbor Plans');
    await view.sees(view.message('High tide is at noon'));
    await view.button('Back').tap();
    await view.sees(view.link('Attic'), 'Back leads to the list');
  });

  check('what is in front of the person is not told', {}, async (view) => {
    const { page } = view;
    await view.row('Garden Club').click();
    await view.sees(view.message('Rain is due tonight'));
    await shell(page, 'tell', RAIN);
    // Another room is told also while the person is in Dirac.
    await shell(page, 'tell', TIDES);
    await eventually(() => noticed(page), ['Harbor Plans: Ada Quill: High tide is at noon']);
    assert.deepEqual(await heard(page), ['message']);
    // The page of the notifications shows them all.
    await view.link('Notifications').click();
    await page.getByRole('button', { name: 'Mark all as read' }).first().waitFor();
    await shell(page, 'tell', { roomId: LOOMS, eventId: '$warp', text: 'The warp is set' });
    await page.waitForTimeout(SETTLED);
    assert.equal((await everNoticed(page)).length, 1);
    // The same room, once the person has gone to another window.
    await view.row('Garden Club').click();
    await view.sees(view.message('Rain is due tonight'));
    await view.inUse(false);
    await shell(page, 'tell', { ...RAIN, eventId: '$beans', text: 'Beans go in first' });
    await eventually(
      async () => (await noticed(page)).at(-1),
      'Garden Club: Ada Quill: Beans go in first'
    );
  });

  check('the room under the settings is told', {}, async (view) => {
    const { page } = view;
    await view.openRoom('Harbor Plans');
    await view.sees(view.message('High tide is at noon'));
    await view.button('Settings').click();
    await view.button('Log out').first().waitFor();
    await shell(page, 'tell', TIDES);
    await eventually(() => noticed(page), ['Harbor Plans: Ada Quill: High tide is at noon']);
    await press(page, 'Harbor Plans');
    await view.button('Log out').first().waitFor({ state: 'detached' });
    await view.sees(view.message('High tide is at noon'));
    assert.equal(address(page), '/home/#harbor:example.org/$tides');
  });

  check('one that is read or deleted goes', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', RAIN);
    await eventually(async () => (await noticed(page)).length, 1);
    await shell(page, 'read', GARDEN, '$rain');
    await eventually(() => noticed(page), []);
    await page.waitForTimeout(RING);
    await shell(page, 'tell', TIDES);
    await eventually(async () => (await noticed(page)).length, 1);
    await shell(page, 'gone', HARBOR, '$tides');
    await eventually(() => noticed(page), []);
    // Read before it was told: never shown.
    await shell(page, 'read', GARDEN, '$beans');
    await shell(page, 'tell', { ...RAIN, eventId: '$beans', text: 'Beans go in first' });
    await page.waitForTimeout(SETTLED);
    assert.equal((await everNoticed(page)).length, 2);
    assert.equal((await heard(page)).length, 2);
  });

  check('one that is read together with an older one goes', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', RAIN);
    await eventually(async () => (await noticed(page)).length, 1);
    await shell(page, 'tell', { ...RAIN, eventId: '$sun', text: 'And sun tomorrow' });
    await eventually(() => noticed(page), ['Garden Club: Ada Quill: And sun tomorrow']);
    await shell(page, 'goneTogether', GARDEN, ['$sun', RAIN.eventId]);
    await eventually(() => noticed(page), []);
  });

  check('nothing is told twice, not even after a reload', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', RAIN);
    await eventually(async () => (await noticed(page)).length, 1);
    await shell(page, 'tell', RAIN);
    await page.waitForTimeout(SETTLED);
    assert.equal((await everNoticed(page)).length, 1);
    await page.reload();
    await away(view);
    await shell(page, 'tell', RAIN);
    await shell(page, 'tell', TIDES);
    await eventually(() => everNoticed(page), ['Harbor Plans: Ada Quill: High tide is at noon']);
    assert.deepEqual(await heard(page), ['message']);
  });

  check('two tabs tell a message once', {}, async (view) => {
    const { page, context } = view;
    const other = await context.newPage();
    await other.goto(page.url());
    const both = [page, other];
    for (const tab of both) await away(view, tab);
    await Promise.all(both.map((tab) => shell(tab, 'tell', RAIN)));
    await Promise.all(both.map((tab) => shell(tab, 'invite', '!shed:example.org', 'Shed')));
    await page.waitForTimeout(2500);
    const all = (await Promise.all(both.map(everNoticed))).flat();
    assert.deepEqual(all.sort(), [
      'Garden Club: Ada Quill: Rain is due tonight',
      'Invitation: You have a new invitation.',
    ]);
    assert.deepEqual((await Promise.all(both.map(heard))).flat().sort(), ['invite', 'message']);
    // In one of them the person reads the room: the other is quiet too.
    await other.getByRole('link', { name: 'Harbor Plans', exact: true }).click();
    await other.getByTestId('timeline').getByText('High tide is at noon').waitFor();
    await other.evaluate(() => {
      document.hasFocus = () => true;
    });
    await Promise.all(both.map((tab) => shell(tab, 'tell', TIDES)));
    await page.waitForTimeout(2500);
    assert.equal((await Promise.all(both.map(everNoticed))).flat().length, 2);
    await other.close();
  });

  check('another account’s message opens in that account', { world: [wren] }, async (view) => {
    const { page } = view;
    await view.openRoom('Attic');
    await view.sees(view.message('Boxes are upstairs'));
    await away(view);
    await shell(page, 'tell', { roomId: MILL, eventId: '$flour', text: 'Flour is in' }, WREN);
    // Each account has its own on the screen.
    await shell(page, 'tell', RAIN);
    await eventually(
      async () => (await noticed(page)).sort(),
      ['Garden Club: Ada Quill: Rain is due tonight', 'Mill Lane: Ada Quill: Flour is in']
    );
    await press(page, 'Mill Lane');
    await eventually(() => view.title.innerText(), 'Mill Lane');
    await view.seesNot(view.link('Attic'));
    // Back leads to where the person was, in the account they were in.
    await page.goBack();
    await view.sees(view.message('Boxes are upstairs'));
    await view.sees(view.row('Garden Club'));
    // The history keeps both, whatever a page did to its address meanwhile.
    await page.goForward();
    await eventually(() => view.title.innerText(), 'Mill Lane');
    await view.seesNot(view.link('Attic'));
    await page.goBack();
    await view.sees(view.message('Boxes are upstairs'));
  });

  check('the notification of an account that is gone goes too', { world: [wren] }, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', { roomId: MILL, eventId: '$flour', text: 'Flour is in' }, WREN);
    await eventually(async () => (await noticed(page)).length, 1);
    await shell(page, 'signedOutElsewhere', WREN);
    await eventually(() => noticed(page), []);
  });

  check(
    'without message content it says only who wrote',
    { settings: { showNotificationContent: false } },
    async (view) => {
      const { page } = view;
      await away(view);
      await shell(page, 'tell', RAIN);
      await eventually(() => noticed(page), ['Garden Club: New message from Ada Quill']);
    }
  );

  for (const [what, settings, browser, shown, sounds] of [
    ['notifications turned off', { showNotifications: false }, {}, 0, 1],
    ['sounds turned off', { isNotificationSounds: false }, {}, 1, 0],
    ['a browser that was told no', {}, { permission: 'denied' }, 0, 1],
  ]) {
    check(`${what}: the other still comes`, { settings, browser }, async (view) => {
      const { page } = view;
      await away(view);
      await shell(page, 'tell', RAIN);
      await page.waitForTimeout(SETTLED);
      assert.deepEqual([(await noticed(page)).length, (await heard(page)).length], [shown, sounds]);
    });
  }

  check('a message that could not be read at first says it later', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', {
      ...RAIN,
      type: 'm.room.encrypted',
      text: 'Encrypted message',
    });
    await eventually(() => noticed(page), ['Garden Club: Ada Quill: Encrypted message']);
    await shell(page, 'tell', RAIN);
    await eventually(() => noticed(page), ['Garden Club: Ada Quill: Rain is due tonight']);
    assert.deepEqual(await heard(page), ['message'], 'heard once');
  });

  check('someone whose mentions are blocked is told as anyone else', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'blocked', '$rain', false);
    await shell(page, 'tell', { ...RAIN, highlight: true });
    await eventually(async () => (await noticed(page)).length, 1);
    assert.deepEqual(await heard(page), []);
  });

  check('a room that the list has not brought yet', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'tell', { roomId: '!new:example.org', eventId: '$first', text: 'Welcome' });
    await page.waitForTimeout(SETTLED);
    assert.deepEqual(await everNoticed(page), []);
    await view.world('addRoom', { roomId: '!new:example.org', name: 'New Pier' });
    await eventually(() => noticed(page), ['New Pier: Ada Quill: Welcome']);
  });

  check('an invitation is told, those from before are not', {}, async (view) => {
    const { page } = view;
    await page.close();
    const again = await view.context.newPage();
    await again.addInitScript(() => {
      window.worldAtStart = [
        ['addRoom', { roomId: '!old:example.org', name: 'Old Shed', membership: 'invited' }],
      ];
    });
    await again.goto(page.url());
    await away(view, again);
    await again.waitForTimeout(SETTLED);
    assert.deepEqual(await everNoticed(again), []);
    await shell(again, 'invite', '!shed:example.org', 'Shed');
    await eventually(() => noticed(again), ['Invitation: You have a new invitation.']);
    assert.deepEqual(await heard(again), ['invite']);
    await press(again, 'Invitation');
    await again.getByRole('button', { name: 'Accept' }).first().waitFor();
    assert.equal(address(again), '/home/invites');
    assert.deepEqual(await noticed(again), []);
    // `finish` reads the page of the view.
    Object.assign(view, { page: again });
  });

  check('an invitation is told also when another one goes', {}, async (view) => {
    const { page } = view;
    await away(view);
    await shell(page, 'invite', '!shed:example.org', 'Shed');
    await eventually(async () => (await everNoticed(page)).length, 1);
    // One is taken back and another comes, in one go.
    await page.evaluate(() => {
      window.shell.uninvite('!shed:example.org');
      window.shell.invite('!barn:example.org', 'Barn');
    });
    await eventually(async () => (await everNoticed(page)).length, 2);
    // And one after the other, at once.
    await shell(page, 'uninvite', '!barn:example.org');
    await page.waitForTimeout(100);
    await page.evaluate(() => {
      window.shell.invite('!loft:example.org', 'Loft');
      window.shell.invite('!quay:example.org', 'Quay');
    });
    await eventually(() => noticed(page), ['Invitation: You have 2 new invitations.']);
    assert.deepEqual(await heard(page), ['invite', 'invite', 'invite']);
  });

  check(
    'a browser that shows none still sounds, once',
    { browser: { refuses: true } },
    async (view) => {
      const { page, context } = view;
      const other = await context.newPage();
      await other.goto(page.url());
      const both = [page, other];
      for (const tab of both) await away(view, tab);
      const sounds = async () => (await Promise.all(both.map(heard))).flat().sort();
      await Promise.all(both.map((tab) => shell(tab, 'invite', '!shed:example.org', 'Shed')));
      await eventually(sounds, ['invite']);
      await Promise.all(both.map((tab) => shell(tab, 'tell', RAIN)));
      await eventually(sounds, ['invite', 'message']);
      await Promise.all(both.map((tab) => tab.evaluate(() => window.world.verify(true))));
      await page.waitForTimeout(SETTLED);
      assert.deepEqual(await sounds(), ['invite', 'invite', 'message']);
      await other.close();
    }
  );

  // Chrome on Android takes notifications from a service worker alone.
  check(
    'a browser that takes none from a page has them from its service worker',
    { browser: { refuses: true, worker: true } },
    async (view) => {
      const { page } = view;
      await away(view);
      await shell(page, 'tell', RAIN);
      await eventually(
        () => noticedByWorker(page),
        ['Garden Club: Ada Quill: Rain is due tonight']
      );
      await page.waitForTimeout(RING);
      await shell(page, 'tell', TIDES);
      const tides = ['Harbor Plans: Ada Quill: High tide is at noon'];
      await eventually(() => noticedByWorker(page), tides);
      assert.deepEqual(await heard(page), ['message', 'message']);
      assert.equal(await pressByWorker(page, 'Harbor Plans'), true);
      await view.sees(view.message('High tide is at noon'));
      assert.equal(address(page), '/home/#harbor:example.org/$tides');
      // One that is read goes from there too.
      await shell(page, 'tell', { ...RAIN, eventId: '$beans', text: 'Beans go in first' });
      await eventually(async () => (await noticedByWorker(page)).length, 1);
      await shell(page, 'read', GARDEN, '$beans');
      await eventually(() => noticedByWorker(page), []);
      await shell(page, 'invite', '!shed:example.org', 'Shed');
      await eventually(() => noticedByWorker(page), ['Invitation: You have a new invitation.']);
    }
  );

  check(
    'a notification left by a page that closed still opens its message',
    { browser: { worker: true } },
    async (view) => {
      const { page } = view;
      await away(view);
      await shell(page, 'tell', TIDES);
      const tides = ['Harbor Plans: Ada Quill: High tide is at noon'];
      await eventually(() => noticed(page), tides);
      assert.deepEqual(await noticedByWorker(page), [], 'the page has its own');
      await page.evaluate(() => window.dispatchEvent(new PageTransitionEvent('pagehide')));
      await eventually(() => noticedByWorker(page), tides);
      assert.deepEqual(await noticed(page), [], 'and not both show it');
      await page.reload();
      await away(view);
      assert.deepEqual(await noticedByWorker(page), tides);
      await pressByWorker(page, 'Harbor Plans');
      await view.sees(view.message('High tide is at noon'));
      assert.equal(address(page), '/home/#harbor:example.org/$tides');
      // Read while no page was there: gone as soon as one is.
      await shell(page, 'tell', RAIN);
      await eventually(async () => (await noticed(page)).length, 1);
      await page.addInitScript((id) => {
        window.addEventListener('DOMContentLoaded', () => {
          const waiting = setInterval(() => {
            if (!window.shell) return;
            clearInterval(waiting);
            window.shell.read(id, '$rain');
          }, 1);
        });
      }, GARDEN);
      await page.reload();
      await away(view);
      await eventually(() => noticedByWorker(page), []);
    }
  );

  // The service worker opens a page at such an address when none is there.
  check(
    'a page opened by a notification opens its message',
    {
      world: [
        wren,
        ['push', MILL, { eventId: '$flour', sender: '@ada:example.org', text: 'Flour is in' }],
      ],
      query: `?notice=${encodeURIComponent(
        JSON.stringify({ account: WREN, opens: 'room', roomId: MILL, eventId: '$flour' })
      )}`,
    },
    async (view) => {
      const { page } = view;
      await eventually(() => view.title.innerText(), 'Mill Lane');
      assert.equal(new URL(page.url()).search, '');
      assert.match(address(page), /!mill:example\.net\/\$flour$/);
      // Once: a reload does not go there again.
      await view.openRoom('Mill Lane');
      await eventually(() => address(page).includes('flour'), false);
      await page.reload();
      await eventually(() => view.title.innerText(), 'Mill Lane');
      await page.waitForTimeout(300);
      assert.doesNotMatch(address(page), /flour/);
    }
  );

  check('the open room is told while nobody is at the computer', {}, async (view) => {
    const { page } = view;
    await view.row('Garden Club').click();
    await view.sees(view.message('Rain is due tonight'));
    await shell(page, 'tell', RAIN);
    await page.waitForTimeout(SETTLED);
    assert.deepEqual(await everNoticed(page), []);
    // The window stays in front, and nobody touches anything for long.
    await page.evaluate(() => {
      const earlier = Date;
      window.Date = new Proxy(earlier, {
        get: (target, key) =>
          key === 'now' ? () => earlier.now() + 60 * 60_000 : Reflect.get(target, key),
      });
    });
    await shell(page, 'tell', { ...RAIN, eventId: '$beans', text: 'Beans go in first' });
    await eventually(() => noticed(page), ['Garden Club: Ada Quill: Beans go in first']);
  });

  check('each sound is there in two formats', {}, async (view) => {
    const { page } = view;
    await page.evaluate(() => {
      const play = HTMLMediaElement.prototype.play;
      Object.assign(window, { formats: [] });
      HTMLMediaElement.prototype.play = function played() {
        /** @type {any} */ (window).formats.push(
          Array.from(this.querySelectorAll('source'), ({ src, type }) => [src, type])
        );
        return play.call(this);
      };
    });
    await away(view);
    await shell(page, 'tell', RAIN);
    await shell(page, 'invite', '!shed:example.org', 'Shed');
    await eventually(async () => (await heard(page)).length, 2);
    const formats = await page.evaluate(() => /** @type {any} */ (window).formats);
    for (const sources of formats) {
      assert.deepEqual(
        sources.map(([, type]) => type),
        ['audio/ogg; codecs=vorbis', 'audio/mpeg']
      );
    }
    const lengths = await page.evaluate(
      (files) =>
        Promise.all(
          files.map(
            (src) =>
              new Promise((resolve) => {
                const player = new Audio(src);
                player.onloadedmetadata = () => resolve(player.duration > 0.1);
                player.onerror = () => resolve(false);
              })
          )
        ),
      formats.flat().map(([src]) => src)
    );
    // Not every browser knows the first; the second plays in all of them.
    assert.deepEqual([lengths[1], lengths[3]], [true, true]);
  });

  check('another device asks to be verified', {}, async (view) => {
    const { page } = view;
    await away(view);
    await view.world('verify', true);
    await eventually(
      () => noticed(page),
      ['New sign-in to verify: OTHERDEVICE signed in to your account. If it is you, verify it.']
    );
    assert.deepEqual(await heard(page), ['invite']);
    await view.world('verify', false);
    await eventually(() => noticed(page), []);
  });

  check('the tab’s icon tells of the other accounts too', { world: [wren] }, async (view) => {
    const { page } = view;
    const mark = () => page.locator('#favicon').getAttribute('data-state');
    await view.sees(view.link('Attic'));
    await view.world('unread', '!ledger:example.org', {});
    await view.world('unread', GARDEN, {});
    await eventually(mark, 'none');
    await view.world('unread', MILL, { messages: 2 });
    await eventually(mark, 'unread');
    await view.world('unread', MILL, { messages: 2, mentions: 1 });
    await eventually(mark, 'highlight');
    // It holds still while the person goes over to the other account.
    await page.evaluate(() => {
      const icon = document.getElementById('favicon');
      const seen = Object.assign(window, { marks: [] }).marks;
      new MutationObserver(() => seen.push(icon.dataset.state)).observe(icon, {
        attributes: true,
      });
    });
    await page.getByRole('button', { name: /^Wren Vale: Home/ }).click();
    await view.sees(view.row('Mill Lane'));
    await page.waitForTimeout(300);
    assert.deepEqual(await page.evaluate(() => /** @type {any} */ (window).marks), []);
    // Gone with the account.
    await shell(page, 'signedOutElsewhere', WREN);
    await eventually(mark, 'none');
  });

  check('one that is to stay quiet here leaves no mark', { world: [wren] }, async (view) => {
    const { page } = view;
    const mark = () => page.locator('#favicon').getAttribute('data-state');
    await view.sees(view.link('Attic'));
    await page.evaluate((who) => localStorage.setItem(`quietAccount${who}`, 'true'), WREN);
    await page.reload();
    await view.sees(view.link('Attic'));
    await view.world('unread', '!ledger:example.org', {});
    await view.world('unread', GARDEN, {});
    await view.world('unread', MILL, { messages: 2, mentions: 1 });
    await page.waitForTimeout(300);
    assert.equal(await mark(), 'none');
  });

  check('the tab’s icon says whether something is unread', {}, async (view) => {
    const { page } = view;
    const mark = () => page.locator('#favicon').getAttribute('data-state');
    await view.sees(view.link('Attic'));
    // Someone was mentioned in the Ledger; the Garden Club has messages.
    await eventually(mark, 'highlight');
    await view.world('unread', '!ledger:example.org', {});
    await eventually(mark, 'unread');
    await view.world('unread', GARDEN, {});
    await eventually(mark, 'none');
    await view.world('unread', GARDEN, { messages: 3, muted: true });
    await view.world('unread', HARBOR, { messages: 3, local: true });
    await page.waitForTimeout(300);
    assert.equal(await mark(), 'none', 'a muted room, and one that is only marked in its row');
    assert.equal(await page.title(), 'Dirac');
    // It stays while the account starts again.
    await view.world('unread', GARDEN, { messages: 3 });
    await eventually(mark, 'unread');
    await shell(page, 'restarting', true);
    await page.getByTestId('client-restarting').waitFor();
    assert.equal(await mark(), 'unread');
    await shell(page, 'restarting', false);
    await page.getByTestId('client-restarting').waitFor({ state: 'detached' });
    assert.equal(await mark(), 'unread');
  });
});
