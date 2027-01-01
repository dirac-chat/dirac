// Calls that ring, in the whole app on the mock backend with a stand-in for
// the screen of a call: the card, its tone and its notification, answering with
// voice or video, declining, a ring that ends by itself or elsewhere, and that
// one ring never sounds twice.
import assert from 'node:assert/strict';
import {
  ADA,
  ADA_CHAT,
  DOV,
  DOV_CHAT,
  HARBOR,
  callSuite,
  eventually,
} from './support/callView.mjs';
import { pressAsItComes, pressSettled, settled } from './support/pressAsItComes.mjs';

const PIER = 'See you at the pier';
// Another account on this device, and who writes with it.
const WREN = '@wren:example.org';
const CLEO = '@cleo:example.org';
const CLEO_CHAT = '!cleo:example.org';
const inHarbor = { at: `/home/${HARBOR}/` };
const inAda = { at: `/home/${ADA_CHAT}/` };
const adaRings = (call, fields) => call.calls('ring', ADA_CHAT, ADA, fields);
/** Signs the other account in, and has Cleo ring it. */
const cleoRings = async (view, call, fields, displayName = 'Wren Vale') => {
  await view.world('addAccount', {
    account: WREN,
    displayName,
    rooms: [
      { roomId: CLEO_CHAT, name: 'Cleo Marsh', isDirect: true, directTargets: [CLEO] },
      { roomId: '!wrens:example.org', name: 'Wren Garden' },
    ],
  });
  await view.world('setMembers', CLEO_CHAT, [{ userId: CLEO, displayName: 'Cleo Marsh' }]);
  await view.world(
    'change',
    CLEO_CHAT,
    {},
    { ownPowerLevel: 50, powerLevels: { users: { [WREN]: 50 } } }
  );
  await call.calls('ring', CLEO_CHAT, CLEO, { id: 'ring-w', ...fields }, WREN);
  await view.sees(call.ring);
};
const whose = (call) =>
  call.ring.getByRole('img', { name: 'Call for your account, Wren Vale.', exact: true });
const action = (call, name) => call.ring.getByRole('button', { name, exact: true });
const silent = (call, what) =>
  eventually(async () => (await call.tones()).sounding, 0, what ?? 'no tone');
const sounds = (call, what) =>
  eventually(async () => (await call.tones()).sounding, 1, what ?? 'one tone');

await callSuite((check) => {
  check('a ring is declined', inHarbor, async (view, call) => {
    await adaRings(call, { intent: 'video' });
    await view.sees(call.ring);
    await eventually(
      // A caller without a picture is the first letter of their name.
      async () => (await call.ring.innerText()).split('\n').filter((line) => line.length > 1),
      ['Ada Quill', 'Video call', 'Decline', 'Voice', 'Video']
    );
    await sounds(call);
    assert.deepEqual(await call.notified(), [], 'the user is looking at it');
    await view.sees(view.message(PIER), 'nothing else moved');
    await pressSettled(action(call, 'Decline'));
    await call.ring.waitFor({ state: 'detached' });
    await silent(call, 'silent once declined');
    await view.askedFor('call.decline', {
      roomId: ADA_CHAT,
      caller: ADA,
      callerDevice: 'PHONE',
      generation: 1,
      notification: '$ring-1',
    });
    assert.deepEqual(await call.calls('starts'), []);
  });

  check('a press made as a ring comes is not for it', inHarbor, async (view, call) => {
    const { page } = view;
    const rings = (id, from, by) => `window.calls.ring('${from}', '${by}', { id: '${id}' })`;
    await pressAsItComes(page, 'Voice', rings('ring-1', ADA_CHAT, ADA));
    await sounds(call, 'the tone waits for nothing');
    await settled(page);
    assert.deepEqual(await call.calls('starts'), []);
    await call.calls('ringsEnd');
    await call.ring.waitFor({ state: 'detached' });
    await pressAsItComes(page, 'Decline', rings('ring-2', ADA_CHAT, ADA));
    await settled(page);
    assert.deepEqual(await view.asked('call.decline'), []);
    await view.sees(call.ring);
    // One that stands there takes a press by key as it takes any other.
    await action(call, 'Decline').focus();
    await page.keyboard.press('Enter');
    await call.ring.waitFor({ state: 'detached' });
    assert.equal((await view.asked('call.decline')).length, 1);
  });

  check('a ring is answered by who presses on and on', inHarbor, async (view, call) => {
    const { page } = view;
    await adaRings(call);
    const { x, y, width, height } = await action(call, 'Voice').boundingBox();
    for (let presses = 0; presses < 15 && (await call.ring.count()) > 0; presses += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.mouse.click(x + width / 2, y + height / 2);
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(150);
    }
    await call.joined();
    assert.equal((await call.calls('starts')).length, 1);
  });

  check('a press made as a ring above ends is not for the next', inHarbor, async (view, call) => {
    await adaRings(call);
    await call.calls('ring', DOV_CHAT, DOV, { id: 'ring-2' });
    await eventually(() => call.ring.count(), 2);
    await settled(view.page);
    const moved = await view.page.evaluate(async () => {
      const cards = () => [...document.querySelectorAll('[role="alertdialog"]')];
      const place = (card) => card.getBoundingClientRect().top;
      const last = cards()[1];
      const before = place(last);
      const buttons = [...cards()[0].querySelectorAll('button')];
      buttons.find((one) => one.textContent.trim() === 'Decline').click();
      while (cards().length > 1) {
        // eslint-disable-next-line no-await-in-loop
        await new Promise((resolve) => {
          requestAnimationFrame(resolve);
        });
      }
      [...last.querySelectorAll('button')]
        .find((one) => one.textContent.trim() === 'Decline')
        .click();
      return place(last) - before;
    });
    assert.ok(moved < 0, `${moved} px`);
    await settled(view.page);
    assert.equal((await view.asked('call.decline')).length, 1);
    await pressSettled(action(call, 'Decline'));
    await call.ring.waitFor({ state: 'detached' });
  });

  check('a caller whose name another has is told by the ID too', inHarbor, async (view, call) => {
    await view.world('setMembers', ADA_CHAT, [
      { userId: '@robin:example.org' },
      { userId: ADA, nameAmbiguous: true },
    ]);
    await adaRings(call);
    await view.sees(call.ring);
    await eventually(() => call.ring.locator(`[data-id-beside="${ADA}"]`).count(), 1);
    assert.equal(await call.ring.getAttribute('aria-label'), `Call from Ada Quill (${ADA})`);
    await pressSettled(action(call, 'Decline'));
  });

  check('a ring is answered with voice', inHarbor, async (view, call) => {
    await adaRings(call);
    await pressSettled(action(call, 'Voice'));
    await call.joined();
    await view.sees(call.bar.getByRole('button', { name: 'Ada Quill' }));
    await eventually(() => view.title.innerText(), 'Ada Quill', 'the chat opened');
    await call.ring.waitFor({ state: 'detached' });
    await silent(call);
    await call.devicesAre(true, false, true, 'without the camera');
    assert.equal(await call.on(({ intent }) => intent), 'join_existing_dm_voice');
    const [start, ...more] = await call.calls('starts');
    assert.deepEqual([start.roomId, start.answering, more], [ADA_CHAT, '$ring-1', []]);
  });

  check('a ring is answered with video, muted if that is set', inHarbor, async (view, call) => {
    await view.row('Voice Deck').click();
    await view.button('Mute Microphone').click();
    await adaRings(call);
    await pressSettled(action(call, 'Video'));
    await call.joined();
    await call.devicesAre(false, true, true, 'with the camera, muted');
  });

  check('one ring sounds once', inHarbor, async (view, call) => {
    const { page } = view;
    await adaRings(call);
    await sounds(call);
    const still = async (what) => {
      await page.waitForTimeout(150);
      assert.deepEqual(await call.tones(), { sounding: 1, started: 1 }, what);
      assert.equal(await call.ring.count(), 1, `${what}: one card`);
    };
    await call.calls('ringsAgain');
    await still('told again');
    await call.calls('lose');
    await call.calls('tellAgain');
    await still('lost and told again');
    await view.inUse(false);
    await view.inUse(true);
    await still('another window in front, and back');
    await page.setViewportSize({ width: 390, height: 780 });
    await page.setViewportSize({ width: 1280, height: 800 });
    await still('another size');
    await view.row('Attic').click();
    await still('another room');

    // Loaded again, the ring is there and makes no noise any more; and a
    // second window shows it in silence.
    await page.reload();
    await view.sees(view.message('Boxes are upstairs'));
    await adaRings(call);
    await view.sees(call.ring);
    await page.waitForTimeout(400);
    assert.deepEqual(await call.tones(), { sounding: 0, started: 0 }, 'after a reload');

    // The caller starting over is another ring.
    await adaRings(call, { id: 'ring-2', generation: 2 });
    await sounds(call, 'the new one');
  });

  check('a ring that nobody answers goes away', inHarbor, async (view, call) => {
    // The ring is a short one: the app has to be there when it starts.
    await view.sees(view.message(PIER));
    await adaRings(call, { expiresTs: await view.page.evaluate(() => Date.now() + 1500) });
    await view.sees(call.ring);
    await sounds(call);
    await call.ring.waitFor({ state: 'detached' });
    await silent(call);
    await call.calls('ringsAgain');
    await view.page.waitForTimeout(200);
    assert.equal(await call.ring.count(), 0, 'also when it is told of again');

    await adaRings(call, { id: 'ring-2' });
    await sounds(call);
    await call.calls('ringsEnd');
    await call.ring.waitFor({ state: 'detached' });
    await silent(call, 'answered on another device');
  });

  check('a ring in a window that is not in use is notified', inHarbor, async (view, call) => {
    await view.inUse(false);
    await adaRings(call);
    await eventually(() => call.notified(), ['Ada Quill: Incoming call']);
    await sounds(call);
    await call.calls('ringsEnd');
    await eventually(() => call.notified(), [], 'the notification goes with it');
  });

  check('a ring names the caller before the members are read', inHarbor, async (view, call) => {
    await view.world('setMembers', ADA_CHAT, []);
    await view.inUse(false);
    await adaRings(call, { senderName: 'Ada Quill' });
    await view.sees(call.ring);
    assert.equal(await call.ring.getAttribute('aria-label'), 'Call from Ada Quill');
    await eventually(() => call.notified(), ['Ada Quill: Incoming call']);
  });

  check(
    'without notification sounds a ring is silent',
    { ...inHarbor, settings: { isNotificationSounds: false } },
    async (view, call) => {
      await adaRings(call);
      await view.sees(call.ring);
      await view.page.waitForTimeout(400);
      assert.deepEqual(await call.tones(), { sounding: 0, started: 0 });
    }
  );

  check('a decline that fails says so and can be tried again', inHarbor, async (view, call) => {
    await call.calls('refuseDecline', 'Not connected');
    await adaRings(call);
    await pressSettled(action(call, 'Decline'));
    await view.sees(call.ring.getByText('Could not decline: Not connected'));
    await sounds(call, 'it goes on ringing');
    await call.calls('refuseDecline');
    await pressSettled(action(call, 'Decline'));
    await call.ring.waitFor({ state: 'detached' });
  });

  check('an answer that comes too late says so', inHarbor, async (view, call) => {
    await adaRings(call);
    await call.calls('refuse', 'bad_request', 'This call has ended');
    await pressSettled(action(call, 'Voice'));
    await view.sees(view.message('Hello Robin'), 'the chat opened');
    await view.sees(view.page.getByText('This call has ended.'));
    await call.over();
    await view.button('Dismiss').click();
    await view.seesNot(view.page.getByText('This call has ended.'));
  });

  check('two rings at once are two cards', inHarbor, async (view, call) => {
    await adaRings(call);
    await call.calls('ring', DOV_CHAT, DOV, { id: 'ring-2' });
    await eventually(() => call.ring.count(), 2);
    const dovs = view.page.getByRole('alertdialog', { name: 'Call from Dov Ashby' });
    await pressSettled(dovs.getByRole('button', { name: 'Voice', exact: true }));
    await call.joined();
    await view.sees(call.bar.getByRole('button', { name: 'Dov Ashby' }));
    await eventually(() => call.ring.count(), 1, 'the other still rings');
    await view.sees(call.ring.getByText('End the current call to answer.'));
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await pressSettled(action(call, 'Voice'));
    await call.joined();
    assert.deepEqual(
      (await call.calls('starts')).map(({ roomId, answering }) => [roomId, answering]),
      [
        [DOV_CHAT, '$ring-2'],
        [ADA_CHAT, '$ring-1'],
      ]
    );
  });

  check('a person rings back while the call to them has failed', inAda, async (view, call) => {
    await call.plan({ failures: 3 });
    await view.button('Start Call').click();
    await adaRings(call);
    await view.sees(call.bar.getByText('Couldn’t connect. Retrying…'));
    await view.page.waitForTimeout(200);
    assert.equal(await call.ring.count(), 0, 'not while it is still tried');
    await view.sees(call.bar.getByText(/^Call failed after 3 attempts/));
    await view.sees(call.ring);
    await sounds(call);
    await pressSettled(action(call, 'Voice'));
    await call.joined();
    await call.ring.waitFor({ state: 'detached' });
    await silent(call);
    assert.equal((await call.calls('starts')).at(-1).answering, '$ring-1');
    await call.devicesAre(true, false, true, 'and they talk');
  });

  check('where one may not call a ring cannot be answered', inHarbor, async (view, call) => {
    await view.world('change', ADA_CHAT, {}, { powerLevels: { users: { [ADA]: 100 } } });
    await adaRings(call);
    await view.sees(call.ring.getByText("You don't have permission to join calls here."));
    assert.equal(await action(call, 'Voice').isDisabled(), true);
    assert.equal(await action(call, 'Video').isDisabled(), true);
    assert.equal(await action(call, 'Decline').isDisabled(), false);
  });

  check('a ring for another account says for which', inHarbor, async (view, call) => {
    await cleoRings(view, call, { intent: 'video' });
    await view.sees(whose(call).getByText('For your account', { exact: true }));
    assert.equal(await call.ring.getAttribute('aria-label'), 'Call from Cleo Marsh');
    await sounds(call);
    assert.deepEqual(await call.notified(), [], 'the user is looking at it');
    await pressSettled(action(call, 'Decline'));
    await call.ring.waitFor({ state: 'detached' });
    await silent(call);
    await view.askedFor('call.decline', {
      roomId: CLEO_CHAT,
      caller: CLEO,
      callerDevice: 'PHONE',
      generation: 1,
      notification: '$ring-w',
    });
    await view.sees(view.message(PIER), 'the same account and room');
    assert.deepEqual(await call.calls('starts'), []);

    // The account on the screen needs no name.
    await adaRings(call);
    await view.sees(call.ring);
    assert.equal(await call.ring.getByRole('img', { name: /^Call for your account/ }).count(), 0);
  });

  check(
    'a long account name is cut in its line',
    { ...inHarbor, phone: true },
    async (view, call) => {
      await cleoRings(view, call, {}, 'Wren Vale of the Garden behind the Old Harbor Wall');
      const line = call.ring.getByRole('img', { name: /^Call for your account/ });
      await view.sees(line);
      const { height, inside, whole, cut } = await line.evaluate((element) => {
        const [words, name] = element.querySelectorAll(':scope > span:not([aria-hidden])');
        const card = element.closest('[role="alertdialog"]').getBoundingClientRect();
        return {
          height: element.getBoundingClientRect().height,
          inside: element.getBoundingClientRect().right <= card.right,
          whole: words.scrollWidth <= words.clientWidth + 1,
          cut: name.scrollWidth > name.clientWidth,
        };
      });
      assert.ok(height <= 24, `one line, not ${height} px`);
      assert.deepEqual({ inside, whole, cut }, { inside: true, whole: true, cut: true });
    }
  );

  check('an answer for another account goes there', inHarbor, async (view, call) => {
    await cleoRings(view, call);
    await pressSettled(action(call, 'Voice'));
    await call.joined();
    await eventually(() => view.title.innerText(), 'Cleo Marsh', 'its chat opened');
    await view.sees(call.bar.getByRole('button', { name: 'Cleo Marsh' }));
    await call.calls('ringsEnd', WREN);
    await silent(call);
    await call.devicesAre(true, false, true, 'without the camera');
    const [start, ...more] = await call.calls('starts');
    assert.deepEqual([start.roomId, start.answering, more], [CLEO_CHAT, '$ring-w', []]);
  });

  check('one answer waits for its account at a time', inHarbor, async (view, call) => {
    await adaRings(call);
    await cleoRings(view, call);
    await eventually(() => call.ring.count(), 2);
    const cleos = view.page.getByRole('alertdialog', { name: 'Call from Cleo Marsh' });
    const adas = view.page.getByRole('alertdialog', { name: 'Call from Ada Quill' });
    await call.calls('slowToOpen', WREN, true);
    await pressSettled(cleos.getByRole('button', { name: 'Voice', exact: true }));
    for (const card of [cleos, adas]) {
      for (const name of ['Voice', 'Video']) {
        await eventually(() => card.getByRole('button', { name, exact: true }).isDisabled(), true);
      }
      assert.equal(await card.getByRole('button', { name: 'Decline' }).isDisabled(), false);
    }
    assert.deepEqual(await call.calls('starts'), []);
    await call.calls('slowToOpen', WREN, false);
    await call.joined();
    await eventually(() => view.title.innerText(), 'Cleo Marsh');
    const starts = await call.calls('starts');
    assert.deepEqual(
      starts.map(({ roomId }) => roomId),
      [CLEO_CHAT]
    );
    await view.sees(adas.getByText('End the current call to answer.'));
  });

  check('a ring reads nobody from the homeserver', inHarbor, async (view, call) => {
    await cleoRings(view, call);
    await adaRings(call);
    await eventually(() => call.ring.count(), 2);
    await view.page.waitForTimeout(400);
    assert.equal(await call.calls('listsMembers', CLEO_CHAT, WREN), false);
    assert.equal(await call.calls('listsMembers', ADA_CHAT), false);
  });

  check('two accounts ring at once', inHarbor, async (view, call) => {
    await adaRings(call);
    await cleoRings(view, call);
    await eventually(() => call.ring.count(), 2);
    await eventually(async () => (await call.tones()).started, 2);
    const cleos = view.page.getByRole('alertdialog', { name: 'Call from Cleo Marsh' });
    const adas = view.page.getByRole('alertdialog', { name: 'Call from Ada Quill' });
    await pressSettled(adas.getByRole('button', { name: 'Voice', exact: true }));
    await call.joined();
    await eventually(() => call.ring.count(), 1, 'the other still rings');
    await view.sees(cleos.getByText('End the current call to answer.'));
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await pressSettled(cleos.getByRole('button', { name: 'Video', exact: true }));
    await call.joined();
    await eventually(() => view.title.innerText(), 'Cleo Marsh');
  });

  check('a ring goes on while the account is switched', inHarbor, async (view, call) => {
    await cleoRings(view, call);
    await sounds(call);
    await view.page.evaluate(() => {
      const card = document.querySelector('[role="alertdialog"]');
      card.dataset.same = 'yes';
    });
    await view.page
      .getByTestId('account-home')
      .and(view.page.getByLabel('Wren Vale: Home'))
      .click();
    await view.sees(view.link('Wren Garden'));
    await eventually(() => whose(call).count(), 0, 'of the account on the screen now');
    assert.equal(await call.ring.getAttribute('data-same'), 'yes', 'the same card');
    assert.deepEqual(await call.tones(), { sounding: 1, started: 1 });
  });

  check('a tap on the notification opens the ring’s account', inHarbor, async (view, call) => {
    await view.inUse(false);
    await cleoRings(view, call);
    await eventually(() => call.notified(), ['Cleo Marsh: Incoming call']);
    await view.inUse(true);
    await view.page.evaluate(() => {
      window.focus = () => undefined;
      window.notified[0].onclick();
    });
    await eventually(() => view.title.innerText(), 'Cleo Marsh');
    await view.sees(call.ring);
    await eventually(() => call.notified(), []);
  });

  check(
    'an account that stays quiet rings without a sound or a notification',
    inHarbor,
    async (view, call) => {
      await view.page.evaluate((account) => {
        localStorage.setItem(`quietAccount${account}`, 'true');
      }, WREN);
      await view.inUse(false);
      await cleoRings(view, call);
      await view.page.waitForTimeout(400);
      assert.deepEqual(await call.tones(), { sounding: 0, started: 0 });
      assert.deepEqual(await call.notified(), []);
    }
  );
});
