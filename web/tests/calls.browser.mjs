// Calls in the whole app on the mock backend, with a stand-in for the screen of
// a call: starting, joining and ending one in a room and in a voice room, its
// buttons in the call and in the bar at the foot, its chat, who is in it, and
// what is said when there can be no call, or when it does not come about.
import assert from 'node:assert/strict';
import {
  ADA,
  ADA_CHAT,
  BRAM,
  DECK,
  DOV,
  HARBOR,
  callSuite,
  eventually,
} from './support/callView.mjs';

const ME = '@robin:example.org';
const NOTICES = '!notices:example.org';
const PIER = 'See you at the pier';
const RAIN = 'Rain is due tonight';
const EMPTY = 'Voice chat’s empty — Be the first to hop in!';
const inHarbor = { at: `/home/${HARBOR}/` };
const inDeck = { at: `/home/${DECK}/` };
const inChat = { at: `/home/${ADA_CHAT}/` };

await callSuite((check) => {
  check('a call in a room takes the place of its messages', inHarbor, async (view, call) => {
    await view.composer.click();
    await view.page.keyboard.type('half a sentence');
    await call.start();
    await eventually(() => call.calls('memberships'), [true], 'in the call for everybody');
    assert.equal(await call.on(({ intent }) => intent), 'start_call_voice');
    await call.sees(true, 'the call is seen');
    await view.seesNot(view.message(PIER));
    await eventually(() => view.title.innerText(), 'Harbor Plans');
    await view.sees(call.bar.getByRole('button', { name: 'Harbor Plans' }), 'the bar names it');
    await call.devicesAre(true, false, true, 'the microphone alone is on');

    await view.button('End').first().click();
    await call.over();
    assert.deepEqual(await call.calls('memberships'), [true, false], 'left for everybody');
    await view.sees(view.message(PIER));
    await eventually(() => view.composer.innerText(), 'half a sentence', 'the text is still there');
    await view.sees(view.button('Start Call'));
  });

  check('a voice room is its call, joined by hand', inDeck, async (view, call) => {
    await view.sees(view.page.getByText(EMPTY));
    assert.deepEqual(await call.calls('starts'), [], 'opening it starts nothing');
    await call.join();
    await call.sees(true);
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await view.sees(view.button('Join'));
    // And again, in a new call: from the room's own row in the list.
    await view.page.getByRole('link', { name: 'Voice Deck' }).click();
    await call.joined();
    assert.equal((await call.calls('starts')).length, 2);
    // Once in the call, the row does nothing more.
    await view.page.getByRole('link', { name: 'Voice Deck' }).click();
    await view.page.waitForTimeout(200);
    assert.equal((await call.calls('starts')).length, 2);
  });

  check('a row in the list opens a voice room without joining it', {}, async (view, call) => {
    await view.page.getByRole('link', { name: 'Voice Deck' }).click();
    await view.sees(view.button('Join'));
    assert.deepEqual(await call.calls('starts'), []);
  });

  check('who is in a call is seen before joining it', {}, async (view, call) => {
    await call.calls('inCall', HARBOR, [ADA, `${BRAM}|PHONE`, `${BRAM}|LAPTOP`]);
    await call.calls('inCall', DECK, [DOV]);
    await view.sees(view.page.getByText('2 Live'), 'people in the list, not their devices');
    await view.sees(view.page.getByText('1 Live'));
    await view.page.getByRole('link', { name: /Harbor Plans/ }).click();
    await view.sees(view.button('Join Call'));
    await eventually(() => view.button('Join Call').innerText(), '2');
    await call.start('Join Call');
    assert.equal(await call.on(({ intent }) => intent), 'join_existing_voice');

    // The bar counts and lists devices, and follows who comes and goes.
    await call.bar.getByText('3 Live').click();
    await eventually(() => view.offered(), ['Ada Quill', 'Bram Tenfold', 'Bram Tenfold']);
    await view.page.keyboard.press('Escape');
    await call.calls('inCall', HARBOR, [ADA]);
    await view.sees(call.bar.getByText('1 Live'), 'someone left');

    await view.page.getByRole('link', { name: /Voice Deck/ }).click();
    await view.sees(view.page.locator(`[data-call-member="${DOV}"]`), 'who is in the other call');
    await view.sees(view.page.getByText('Already in another call — End the current call to join!'));
    assert.equal(await view.button('Join').isDisabled(), true);
  });

  check('the bar says who speaks', inHarbor, async (view, call) => {
    await call.calls('inCall', HARBOR, [ADA, BRAM]);
    await call.start('Join Call');
    await call.on((screen, who) => screen.person(who), BRAM);
    // The bar looks for new tiles when the people in the call change.
    await call.calls('inCall', HARBOR, [ADA, BRAM, ME]);
    await call.on((screen, who) => screen.speak(who, true), BRAM);
    await view.sees(call.bar.getByText('Bram Tenfold', { exact: false }), 'Bram speaks');
    await call.on((screen, who) => screen.speak(who, false), BRAM);
    await view.seesNot(call.bar.getByText('Bram Tenfold', { exact: false }), 'and is silent');
  });

  check('what is set before a call is how it starts', inDeck, async (view, call) => {
    await view.button('Turn Off Microphone').click();
    await view.button('Start Camera').click();
    await call.join();
    assert.equal(await call.on(({ intent }) => intent), 'start_call');
    await call.devicesAre(false, true, true, 'the camera alone is on');
    await view.button('End').first().click();
    await call.over();
    // It is kept, also for the next start of the app.
    await view.page.reload();
    await view.sees(view.button('Turn On Microphone'));
    await view.sees(view.button('Stop Camera'));
    await view.button('Turn Off Sound').click();
    await view.button('Stop Camera').click();
    await call.join();
    await call.devicesAre(false, false, false, 'nothing is on');
  });

  check('microphone, sound and camera in the call and in the bar', inHarbor, async (view, call) => {
    await call.start();
    await call.devicesAre(true, false, true, 'at first');
    const inCall = (name) => view.button(name).first();
    const inBar = (name) => call.bar.getByRole('button', { name, exact: true });

    await inCall('Turn Off Microphone').click();
    await call.devicesAre(false, false, true, 'muted');
    await view.sees(inBar('Turn On Microphone'), 'the bar says so');
    await inBar('Start Camera').click();
    await call.devicesAre(false, true, true, 'with the camera');
    await view.sees(inCall('Stop Camera'), 'the call says so');
    await inBar('Turn On Microphone').click();
    await call.devicesAre(true, true, true, 'heard again');

    // Without the sound nobody is heard, those who come later neither, and
    // the microphone goes with it; the sound comes back with the microphone.
    await inBar('Turn Off Sound').click();
    await call.devicesAre(false, true, false, 'deaf and mute');
    await call.on((screen, who) => screen.person(who), BRAM);
    await call.devicesAre(false, true, false, 'someone came');
    await inCall('Turn On Microphone').click();
    await call.devicesAre(true, true, true, 'all on');
    await inCall('Turn Off Sound').click();
    await call.devicesAre(false, true, false, 'deaf again');
    await inCall('Turn On Sound').click();
    await call.devicesAre(false, true, true, 'the sound alone comes back');
  });

  check('sharing, the layout, reactions and settings', inHarbor, async (view, call) => {
    await call.start();
    await view.button('Start Screenshare').first().click();
    await view.sees(call.bar.getByRole('button', { name: 'Stop Screenshare' }));
    const pick = async (name) => {
      await view.button('Call options').click();
      await view.choose(name);
    };
    await pick('Spotlight View');
    await pick('Grid View');
    await pick('Reactions');
    await pick('Settings');
    assert.deepEqual(await call.on(({ pressed }) => pressed), ['reactions', 'settings']);
    await call.bar.getByRole('button', { name: 'Stop Screenshare' }).click();
    await view.sees(view.button('Start Screenshare').first());
  });

  check('a call with its chat beside it', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    await view.button('Open Chat').click();
    await view.sees(view.message(PIER), 'the messages');
    await call.sees(true, 'and the call beside them');
    await view.composer.click();
    await view.page.keyboard.type('Can you hear me?');
    await view.page.keyboard.press('Enter');
    await view.sees(view.message('Can you hear me?'));
    await view.button('Close chat').click();
    await view.seesNot(view.message(PIER));
    await call.sees(true);
    assert.equal(await call.mark(), mark, 'the same call');
  });

  check('the call goes on in other rooms, and the bar leads back', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    await call.sees(false, 'not over another room');
    assert.equal(await view.button('Start Call').isDisabled(), true, 'one call at a time');
    await call.bar.getByRole('button', { name: 'Turn Off Microphone' }).click();
    await call.bar.getByRole('button', { name: 'Harbor Plans' }).click();
    await call.sees(true, 'back in it');
    await call.devicesAre(false, false, true, 'as it was left');
    assert.equal(await call.mark(), mark, 'the same call');

    await view.row('Garden Club').click();
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await view.sees(view.message(RAIN));
    assert.equal(await view.button('Start Call').isDisabled(), false);
  });

  check(
    'a homeserver that cannot be asked is not said to have no calls',
    { ...inDeck, query: '?calls=unreachable' },
    async (view, call) => {
      await view.sees(view.page.getByText('Asking your homeserver whether it supports calling…'));
      assert.equal(
        await view.page.getByText('does not support calling', { exact: false }).count(),
        0
      );
      assert.equal(await view.button('Join').isDisabled(), true);
      // A call others are in shows that calls work.
      await call.calls('inCall', DECK, [ADA]);
      await call.join();
    }
  );

  check(
    'without a call server no call starts, but others’ can be joined',
    { ...inDeck, query: '?calls=none' },
    async (view, call) => {
      await view.sees(
        view.page.getByText('Your homeserver does not support calling.', { exact: false })
      );
      assert.equal(await view.button('Join').isDisabled(), true);
      await call.calls('inCall', DECK, [ADA]);
      await call.join();
      await view.button('End').first().click();
      await call.over();
      await view.row('Harbor Plans').click();
      assert.equal(await view.button('Start Call').isDisabled(), true);
      await call.calls('inCall', HARBOR, [ADA]);
      await call.start('Join Call');
    }
  );

  check(
    'where one may not call, there is no way to',
    { at: `/home/${NOTICES}/` },
    async (view, call) => {
      await view.sees(view.message('Gates close at six'));
      assert.equal(await view.button('Start Call').isDisabled(), true);
      await call.calls('inCall', NOTICES, [ADA]);
      await view.sees(view.button('Join Call'));
      assert.equal(await view.button('Join Call').isDisabled(), true);
    }
  );

  check('a call in another window of the account', inDeck, async (view, call) => {
    const elsewhere = view.page.getByText(
      'You are in a call in another window — End it there to join here!'
    );
    // Known before: there is no way in.
    await call.calls('inCall', DECK, [`${ME}|MOCKDEVICE`], true);
    await view.sees(elsewhere);
    assert.equal(await view.button('Join').isDisabled(), true);
    await call.calls('inCall', DECK, []);
    await view.seesNot(elsewhere);
    // Told only when it is tried.
    await call.calls('refuse', 'conflict');
    await view.button('Join').click();
    await view.sees(elsewhere);
    await call.over();
    await call.calls('refuse');
    await call.join();
    await view.seesNot(elsewhere);
  });

  check('a room says it too when a call cannot start for another', inHarbor, async (view, call) => {
    const elsewhere = view.page.getByText(
      'You are in a call in another window — End it there to call here!'
    );
    // Known before: the button is off.
    await eventually(() => view.button('Start Call').isDisabled(), false);
    await call.calls('inCall', HARBOR, [`${ME}|MOCKDEVICE`], true);
    await eventually(() => view.button('Join Call').isDisabled(), true);
    await call.calls('inCall', HARBOR, []);
    await eventually(() => view.button('Start Call').isDisabled(), false);
    // Told only when it is tried.
    await call.calls('refuse', 'conflict');
    await view.button('Start Call').click();
    await view.sees(elsewhere);
    await call.over();
    await view.sees(view.message(PIER));
    await view.button('Dismiss').click();
    await view.seesNot(elsewhere);
    await view.button('Start Call').click();
    await view.sees(elsewhere);
    await call.calls('refuse');
    await call.start();
    await view.seesNot(elsewhere);
  });

  check('a call held for a replaced identity asks first', inHarbor, async (view, call) => {
    const question = view.page.getByTestId('replaced-in-call');
    const refused = 'someone in the room has another identity than the verified one';
    const hold = async () => {
      await view.world('setReplaced', HARBOR, [DOV]);
      await call.calls('refuse', 'bad_request', refused);
      await eventually(() => view.button('Start Call').isDisabled(), false);
      await view.button('Start Call').click();
      await view.sees(question);
      assert.ok((await question.innerText()).includes('Dov Ashby'));
    };
    await hold();
    assert.equal(await view.page.getByText('could not start').count(), 0);
    await question.getByRole('button', { name: 'Cancel', exact: true }).click();
    await question.waitFor({ state: 'detached' });
    await call.over();
    assert.deepEqual(await view.asked('user.giveUpVerification'), []);

    await hold();
    await question.getByRole('button', { name: 'Verify Again', exact: true }).click();
    await eventually(
      async () => (await view.asked('verification.requestUser')).map(({ userId }) => userId),
      [DOV]
    );
    await question.waitFor({ state: 'detached' });
    await call.over();

    await hold();
    await call.calls('refuse');
    await question.getByRole('button', { name: 'Join Anyway', exact: true }).click();
    await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
    await question.waitFor({ state: 'detached' });
    await call.joined();
  });

  check(
    'an identity replaced during a call leaves the call as it is',
    inHarbor,
    async (view, call) => {
      const line = view.page.getByTestId('replaced-while-calling');
      await call.calls('inCall', HARBOR, [ADA, BRAM]);
      await call.start('Join Call');
      const mark = await call.mark();
      await view.world('setReplaced', HARBOR, [DOV]);
      await view.page.waitForTimeout(300);
      assert.equal(await line.count(), 0, 'Dov is not in the call');
      await call.calls('inCall', HARBOR, [ADA, BRAM, DOV]);
      await view.sees(line);
      assert.ok((await line.innerText()).includes('Dov Ashby'));
      await call.sees(true, 'the call is still seen');
      await line.getByRole('button', { name: 'Verify Again', exact: true }).click();
      await eventually(
        async () => (await view.asked('verification.requestUser')).map(({ userId }) => userId),
        [DOV]
      );

      // It goes along with the call to other rooms, above the bar.
      await view.row('Garden Club').click();
      await view.sees(view.message(RAIN));
      await eventually(() => line.count(), 1);
      await view.sees(line);
      await line.getByRole('button', { name: 'Share Anyway', exact: true }).click();
      await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
      await line.waitFor({ state: 'detached' });
      assert.equal(await call.mark(), mark, 'it was one call all along');
    }
  );

  check('a call that cannot start says so', inHarbor, async (view, call) => {
    const trouble = view.page
      .getByText('The call in Harbor Plans could not start. Try again in a moment.')
      .last();
    await call.calls('refuse', 'internal', 'the store is gone');
    await view.button('Start Call').click();
    await view.sees(trouble);
    await call.over();
    await view.sees(view.message(PIER));
    // The next start takes it back.
    await call.calls('refuse');
    await call.start();
    await view.seesNot(trouble);
  });

  check('a call that is cut off says so, wherever one is', inHarbor, async (view, call) => {
    const trouble = view.page.getByText('The call in Harbor Plans was cut off.', { exact: false });
    await call.start();
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    await call.calls('end');
    await call.over();
    await view.sees(trouble.last());
    await view.button('Dismiss').click();
    await view.seesNot(trouble.last());

    // One the user ends, or that ends with its room, needs no word.
    await call.start();
    await call.plan({ leaves: false });
    await call.bar.getByText('End', { exact: true }).click();
    await call.calls('end');
    await call.over();
    await call.plan({});
    await call.start();
    await call.calls('end', 'bad_request', 'no longer in the room');
    await call.over();
    await view.page.waitForTimeout(150);
    assert.equal(await view.page.getByText('was cut off', { exact: false }).count(), 0);
  });

  check('a call that does not get through is tried three times', inHarbor, async (view, call) => {
    await call.plan({ failures: 3 });
    await view.button('Start Call').click();
    await view.sees(view.page.getByText(/^Couldn't connect — retrying/).first());
    await view.sees(call.bar.getByText('Cancel'));
    await view.sees(call.bar.getByText('Call failed after 3 attempts: Call service refused'));
    assert.equal((await call.calls('starts')).length, 3);
    // Its own error page is seen, and Retry starts over.
    await call.sees(true);
    await call.bar.getByRole('button', { name: 'Retry', exact: true }).click();
    await call.joined();
    assert.equal((await call.calls('starts')).length, 4);
    await view.button('End').first().click();
    await call.over();
  });

  check('what is muted stays muted in the next try', inHarbor, async (view, call) => {
    const fail = () => call.on((screen) => screen.fail('Call service refused'));
    const nth = (count) =>
      eventually(async () => (await call.calls('starts')).length, count, `start ${count}`);
    await call.plan({ connects: false });
    await call.start();
    await view.button('Turn Off Microphone').first().click();
    await call.devicesAre(false, false, true, 'muted');
    await fail();
    await nth(2);
    await call.devicesAre(false, false, true, 'muted in the second try');
    await fail();
    await nth(3);
    await call.devicesAre(false, false, true, 'and in the third');
    await fail();
    await call.plan({});
    // By its name alone: the line beside it says "retrying" until the failure is drawn.
    await call.bar.getByRole('button', { name: 'Retry', exact: true }).click();
    await nth(4);
    await call.joined();
    await call.devicesAre(false, false, true, 'and when tried again by hand');
    await view.sees(view.button('Turn On Microphone').first());
  });

  check('a call to a person rings them also when it is tried again', inChat, async (view, call) => {
    // Element Call rings for a call that is started, never for one that is joined.
    const intent = () => call.on((screen) => screen.intent);
    await call.plan({ failures: 3 });
    await view.button('Start Call').click();
    await view.sees(call.bar.getByText(/^Call failed after 3 attempts/));
    await view.page.getByRole('button', { name: 'Retry' }).first().click();
    await call.joined();
    assert.equal(await intent(), 'start_call_dm_voice');
    // Once they are in it together, it is that call that goes on.
    await eventually(() => call.calls('memberships'), [true]);
    await call.on((screen) => screen.fail('Connection lost'));
    await (await call.screen()).getByRole('button', { name: 'Reconnect' }).click();
    await eventually(async () => (await call.calls('starts')).length, 5, 'a new call');
    await call.joined();
    assert.equal(await intent(), 'join_existing_dm_voice');
  });

  check('Cancel stops the tries for good', inHarbor, async (view, call) => {
    await call.plan({ failures: 9 });
    await view.button('Start Call').click();
    await view.button('Cancel').first().click();
    await call.over();
    await view.sees(view.message(PIER));
    const tried = (await call.calls('starts')).length;
    await view.page.waitForTimeout(3500);
    assert.equal((await call.calls('starts')).length, tried, 'nothing is tried any more');
    await call.over();
  });

  check(
    'a call that breaks off shows why, with Reconnect and Close',
    inHarbor,
    async (view, call) => {
      await call.start();
      await view.button('Turn Off Microphone').first().click();
      await call.devicesAre(false, false, true, 'muted');
      await call.on((screen) => screen.fail('Connection lost'));
      await view.sees(call.bar.getByText('Connection lost'), 'the bar says it');
      const screen = await call.screen();
      await screen.getByRole('button', { name: 'Reconnect' }).click();
      await eventually(async () => (await call.calls('starts')).length, 2, 'a new call');
      await call.devicesAre(false, false, true, 'muted as before');
      await call.on((page) => page.fail('Connection lost'));
      await call.bar.getByText('Close').click();
      await call.over();
    }
  );

  check('End works without an answer from the call', inHarbor, async (view, call) => {
    await call.plan({ leaves: false });
    await call.start();
    await view.button('End').first().click();
    await view.page.waitForTimeout(3000);
    await call.over();
  });

  check(
    'a call that ends without closing shows what is left of it',
    inHarbor,
    async (view, call) => {
      await call.start();
      await call.on((screen) => screen.say('im.vector.hangup'));
      await call.sees(false, 'nobody is heard any more');
      // It may still say why: then its screen comes back, with a way out.
      await view.sees(call.bar.getByText('Call failed'));
      await call.sees(true, 'its last word');
      assert.equal(await call.bar.getByRole('button', { name: /Microphone/ }).isDisabled(), true);
      await call.bar.getByRole('button', { name: 'Close', exact: true }).click();
      await call.over();
      await view.sees(view.message(PIER));
    }
  );

  check('a call the other side ends is over here', inChat, async (view, call) => {
    await call.start();
    assert.equal(await call.on(({ intent }) => intent), 'start_call_dm_voice');
    await call.on((screen) => screen.leave());
    await call.over();
    await view.sees(view.message('Hello Robin'));
  });
});
