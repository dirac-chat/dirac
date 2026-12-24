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

const PIER = 'See you at the pier';
const inHarbor = { at: `/home/${HARBOR}/` };
const inAda = { at: `/home/${ADA_CHAT}/` };
const adaRings = (call, fields) => call.calls('ring', ADA_CHAT, ADA, fields);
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
    await action(call, 'Decline').click();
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

  check('a caller whose name another has is told by the ID too', inHarbor, async (view, call) => {
    await view.world('setMembers', ADA_CHAT, [
      { userId: '@robin:example.org' },
      { userId: ADA, nameAmbiguous: true },
    ]);
    await adaRings(call);
    await view.sees(call.ring);
    await eventually(() => call.ring.locator(`[data-id-beside="${ADA}"]`).count(), 1);
    assert.equal(await call.ring.getAttribute('aria-label'), `Call from Ada Quill (${ADA})`);
    await action(call, 'Decline').click();
  });

  check('a ring is answered with voice', inHarbor, async (view, call) => {
    await adaRings(call);
    await action(call, 'Voice').click();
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
    await view.button('Turn Off Microphone').click();
    await adaRings(call);
    await action(call, 'Video').click();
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
    await action(call, 'Decline').click();
    await view.sees(call.ring.getByText('Could not decline: Not connected'));
    await sounds(call, 'it goes on ringing');
    await call.calls('refuseDecline');
    await action(call, 'Decline').click();
    await call.ring.waitFor({ state: 'detached' });
  });

  check('an answer that comes too late says so', inHarbor, async (view, call) => {
    await adaRings(call);
    await call.calls('refuse', 'bad_request', 'This call has ended');
    await action(call, 'Voice').click();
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
    await view.page
      .getByRole('alertdialog', { name: 'Call from Dov Ashby' })
      .getByRole('button', { name: 'Voice', exact: true })
      .click();
    await call.joined();
    await view.sees(call.bar.getByRole('button', { name: 'Dov Ashby' }));
    await eventually(() => call.ring.count(), 1, 'the other still rings');
    await view.sees(call.ring.getByText('End the current call to answer.'));
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await action(call, 'Voice').click();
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
    await view.sees(call.bar.getByText(/^Couldn't connect/));
    await view.page.waitForTimeout(200);
    assert.equal(await call.ring.count(), 0, 'not while it is still tried');
    await view.sees(call.bar.getByText(/^Call failed after 3 attempts/));
    await view.sees(call.ring);
    await sounds(call);
    await action(call, 'Voice').click();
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
});
