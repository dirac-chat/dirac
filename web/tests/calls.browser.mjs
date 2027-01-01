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
  GARDEN,
  HARBOR,
  callSuite,
  eventually,
} from './support/callView.mjs';
import { onScreen } from './support/callCovers.mjs';
import { NOW } from './support/mainView.mjs';
import { message } from './support/mediaFiles.mjs';
import { pressAsItComes, pressSettled } from './support/pressAsItComes.mjs';

const ME = '@robin:example.org';
const NOTICES = '!notices:example.org';
const PIER = 'See you at the pier';
const RAIN = 'Rain is due tonight';
const EMPTY = 'No one’s in the call yet.';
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

  check('a double click opens a voice room without joining it', {}, async (view, call) => {
    await view.page.getByRole('link', { name: 'Voice Deck' }).dblclick();
    await view.sees(view.button('Join'));
    await view.page.waitForTimeout(200);
    assert.deepEqual(await call.calls('starts'), []);
    // Nor when the room comes up between its two presses.
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    const row = view.page.getByRole('link', { name: 'Voice Deck' });
    const { x, y, width, height } = await row.boundingBox();
    await view.page.mouse.move(x + width / 2, y + height / 2);
    const press = async (clickCount) => {
      await view.page.mouse.down({ clickCount });
      await view.page.mouse.up({ clickCount });
    };
    await press(1);
    await view.sees(view.button('Join'));
    await press(2);
    await view.page.waitForTimeout(200);
    assert.deepEqual(await call.calls('starts'), [], 'the second press joins nothing');
    await press(1);
    await call.joined();
    assert.equal((await call.calls('starts')).length, 1, 'a press on the open room joins');
  });

  check('the call of a room says what it does, by keyboard too', inHarbor, async (view, call) => {
    const hint = () => view.page.getByRole('tooltip').allInnerTexts();
    const button = view.button('Start Call');
    await view.sees(view.message(PIER));
    await eventually(() => button.isEnabled(), true);
    await button.focus();
    await eventually(hint, ['Start Call']);
    await button.blur();
    await eventually(hint, []);
    // Why it is off is said to a pointer.
    await call.calls('inCall', HARBOR, [`${ME}|MOCKDEVICE`], true);
    const { x, y, width, height } = await view.button('Join Call').boundingBox();
    await view.page.mouse.move(x + width / 2, y + height / 2);
    await eventually(hint, ['You’re already in this call in another window']);
  });

  check('leaving the page during a call is asked about', inHarbor, async (view, call) => {
    // What the browser asks the page before it closes it or loads it again.
    const asks = () =>
      view.page.evaluate(() => {
        const event = new Event('beforeunload', { cancelable: true });
        window.dispatchEvent(event);
        return event.defaultPrevented;
      });
    assert.equal(await asks(), false, 'without a call nothing is asked');
    await call.start();
    assert.equal(await asks(), true);
    await view.row('Garden Club').click();
    assert.equal(await asks(), true, 'in another room too');
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    assert.equal(await asks(), false, 'nor after it');
  });

  check('a relay out of reach is said wherever one is', inHarbor, async (view, call) => {
    const said = { type: 'dirac-call-relay-unreachable', port: 34780 };
    const tell = () =>
      call.on((_, message) => window.parent.postMessage(message, window.location.origin), said);
    const inRoom = view.page.getByTestId('call-relay-notice');
    const anywhere = view.page.getByText(
      'Dirac couldn’t reach the call relay. Open Harbor Plans for details.',
      { exact: false }
    );
    await call.start();
    // From anywhere but the call's frame it means nothing.
    await view.page.evaluate((message) => window.postMessage(message, '*'), said);
    await view.page.waitForTimeout(150);
    await call.sees(true);
    await tell();
    await call.over();
    await view.sees(inRoom.getByText('34780/udp', { exact: false }));
    assert.equal(await anywhere.count(), 0, 'the room says it, and nothing else');

    await call.start();
    await view.seesNot(inRoom);
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    await tell();
    await call.over();
    await view.sees(anywhere.last());
    await view.row('Harbor Plans').click();
    await view.sees(inRoom);
    // The next start takes it back.
    await call.start();
    await view.seesNot(anywhere.last());
  });

  check('the screen of a call may do what it needs alone', inHarbor, async (view, call) => {
    await call.start();
    const frame = view.page.locator('iframe[title="Call Embed"]');
    assert.equal(
      await frame.getAttribute('sandbox'),
      'allow-scripts allow-same-origin allow-forms allow-popups'
    );
    // It has nothing to ask with a dialog of the browser, which would stop the app.
    assert.equal(await call.on(() => window.confirm('Leave?')), false);
    // What it says of a failure takes the room there is for it.
    await call.on((screen) => screen.fail('Lost '.repeat(5000)));
    const lost = call.bar.getByText(/^Lost Lost/);
    await view.sees(lost);
    assert.ok((await lost.innerText()).length <= 160);
    const bar = await call.bar.boundingBox();
    assert.equal(Math.round(bar.height), 39);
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
    await view.sees(view.page.getByText('End your current call before joining this one.'));
    assert.equal(await view.button('Join').isDisabled(), true);
  });

  check('many people in a voice room are listed on request', inDeck, async (view, call) => {
    const rows = view.page.locator('[data-call-member]');
    const crew = [ADA, BRAM, DOV, `${ADA}|PHONE`, `${BRAM}|PHONE|voice`];
    await call.calls('inCall', DECK, crew);
    await eventually(() => rows.count(), 4);
    await view.button('+1 Other').click();
    await eventually(() => rows.count(), 5);
    // Someone who comes meanwhile is in the open list at once.
    await call.calls('inCall', DECK, [...crew, `${DOV}|PHONE`]);
    await eventually(() => rows.count(), 6);
    await view.button('Collapse').click();
    await eventually(() => rows.count(), 4);
    await view.sees(view.button('+2 Others'));
    await rows.first().click();
    await view.sees(view.page.getByText(ADA, { exact: true }).last(), 'whose row it is');
  });

  check('the bar says who speaks', inHarbor, async (view, call) => {
    await call.calls('inCall', HARBOR, [ADA, BRAM]);
    await call.start('Join Call');
    await call.on((screen, who) => screen.person(who), BRAM);
    // Nothing else changes: the call shows somebody later than the room knows of them.
    await call.on((screen, who) => screen.speak(who, true), BRAM);
    await view.sees(call.bar.getByText('Bram Tenfold', { exact: false }), 'Bram speaks');
    await call.on((screen, who) => screen.speak(who, false), BRAM);
    await view.seesNot(call.bar.getByText('Bram Tenfold', { exact: false }), 'and is silent');
  });

  check('what is set before a call is how it starts', inDeck, async (view, call) => {
    await view.button('Mute Microphone').click();
    await view.button('Turn On Camera').click();
    await call.join();
    assert.equal(await call.on(({ intent }) => intent), 'start_call');
    await call.devicesAre(false, true, true, 'the camera alone is on');
    await view.button('End').first().click();
    await call.over();
    // It is kept, also for the next start of the app.
    await view.page.reload();
    await view.sees(view.button('Unmute Microphone'));
    await view.sees(view.button('Turn Off Camera'));
    await view.button('Turn Off Sound').click();
    await view.button('Turn Off Camera').click();
    await call.join();
    await call.devicesAre(false, false, false, 'nothing is on');
  });

  check('who hears nobody before a call is not heard either', inDeck, async (view, call) => {
    const are = (...names) =>
      eventually(
        () => call.offered('Mute Microphone', 'Turn Off Sound', 'Turn Off Camera'),
        names,
        'what is on'
      );
    await are('Mute Microphone', 'Turn Off Sound');
    await view.button('Turn Off Sound').click();
    await are();
    await view.button('Turn On Sound').click();
    await are('Turn Off Sound');
    await view.button('Turn Off Sound').click();
    await view.button('Unmute Microphone').click();
    await are('Mute Microphone', 'Turn Off Sound');
    await call.join();
    await call.devicesAre(true, false, true, 'and so it starts');
  });

  check(
    'the buttons show from the start what is asked of the call',
    inHarbor,
    async (view, call) => {
      // Every name a button in the bar or in the call has had for the microphone.
      await view.page.evaluate(() => {
        const names = new Set();
        const look = () => {
          document
            .querySelectorAll('button[aria-label$="Microphone"]')
            .forEach((button) => names.add(button.getAttribute('aria-label')));
          document.documentElement.dataset.names = [...names].join();
        };
        new MutationObserver(look).observe(document.body, {
          subtree: true,
          childList: true,
          attributeFilter: ['aria-label'],
        });
      });
      await call.start();
      await call.devicesAre(true, false, true, 'at first');
      const shown = await view.page.evaluate(() => document.documentElement.dataset.names);
      assert.equal(shown, 'Mute Microphone');
      // The call's first word of its devices is answered with how they shall be.
      const told = await call.on(({ heard }) =>
        heard.filter(({ action }) => action === 'io.element.device_mute').map(({ data }) => data)
      );
      assert.deepEqual(told, [{ audio_enabled: true, video_enabled: false }]);
    }
  );

  check('a newer build of the app waits for the end of a call', inHarbor, async (view, call) => {
    const waits = () => view.page.evaluate(() => window.mockBackend.held());
    assert.equal(await waits(), false);
    await call.start();
    assert.equal(await waits(), true);
    await view.row('Garden Club').click();
    await view.sees(view.message(RAIN));
    assert.equal(await waits(), true, 'in another room too');
    await call.bar.getByText('End', { exact: true }).click();
    await call.over();
    await eventually(waits, false, 'after the call');
    // Nothing waits for a call that did not start.
    await call.calls('refuse', 'internal', 'the store is gone');
    await view.row('Harbor Plans').click();
    await view.button('Start Call').click();
    await view.sees(
      view.page.getByText('Couldn’t connect to the call in', { exact: false }).last()
    );
    await eventually(waits, false, 'nor after one that failed');
  });

  check('the page of a call fits into the app', inHarbor, async (view, call) => {
    await call.start();
    const [frame] = call.frames();
    const query = Object.fromEntries(new URL(frame.url()).searchParams);
    assert.equal(query.userId, ME);
    assert.equal(query.roomId, HARBOR);
    assert.equal(query.background, 'solid');
    assert.equal(query.confineToRoom, 'true');
    assert.equal(query.skipLobby, 'true');
    assert.equal('header' in query, false, 'its own bar on a phone');
    // What the app has buttons of its own for is not seen, but keeps its size,
    // by which the tiles are laid out.
    const looks = () =>
      frame.evaluate(() => {
        const foot = document.getElementById('footer-container');
        const { visibility } = getComputedStyle(foot);
        const { backgroundImage } = getComputedStyle(document.body);
        return { visibility, high: foot.offsetHeight > 0, backgroundImage };
      });
    await eventually(looks, { visibility: 'hidden', high: true, backgroundImage: 'none' }, 'looks');
  });

  check('microphone, sound and camera in the call and in the bar', inHarbor, async (view, call) => {
    await call.start();
    await call.devicesAre(true, false, true, 'at first');
    const inCall = (name) => view.button(name).first();
    const inBar = (name) => call.bar.getByRole('button', { name, exact: true });

    await inCall('Mute Microphone').click();
    await call.devicesAre(false, false, true, 'muted');
    await view.sees(inBar('Unmute Microphone'), 'the bar says so');
    await inBar('Turn On Camera').click();
    await call.devicesAre(false, true, true, 'with the camera');
    await view.sees(inCall('Turn Off Camera'), 'the call says so');
    await inBar('Unmute Microphone').click();
    await call.devicesAre(true, true, true, 'heard again');

    // Without the sound nobody is heard, those who come later neither, and
    // the microphone goes with it; the sound comes back with the microphone.
    await inBar('Turn Off Sound').click();
    await call.devicesAre(false, true, false, 'deaf and mute');
    await call.on((screen, who) => screen.person(who), BRAM);
    await call.devicesAre(false, true, false, 'someone came');
    await inCall('Unmute Microphone').click();
    await call.devicesAre(true, true, true, 'all on');
    await inCall('Turn Off Sound').click();
    await call.devicesAre(false, true, false, 'deaf again');
    await inCall('Turn On Sound').click();
    await call.devicesAre(false, true, true, 'the sound alone comes back');
  });

  check('sharing, the layout, reactions and settings', inHarbor, async (view, call) => {
    await call.start();
    await view.button('Share Screen').first().click();
    await view.sees(call.bar.getByRole('button', { name: 'Stop Sharing Screen' }));
    const pick = async (name) => {
      await view.button('Call options').click();
      await view.choose(name);
    };
    await pick('Spotlight View');
    await pick('Grid View');
    // It follows what is chosen in the call itself, also while it is open.
    await view.button('Call options').click();
    await view.sees(view.page.getByRole('button', { name: 'Spotlight View' }));
    const [frame] = call.frames();
    await frame.evaluate(() => document.querySelector('input[value="spotlight"]').click());
    await view.choose('Grid View');
    await pick('Reactions');
    await pick('Settings');
    assert.deepEqual(await call.on(({ pressed }) => pressed), ['reactions', 'settings']);
    await call.bar.getByRole('button', { name: 'Stop Sharing Screen' }).click();
    await view.sees(view.button('Share Screen').first());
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

  // Upright, and half of an iPad.
  for (const [width, height] of [
    [900, 1000],
    [683, 1032],
  ]) {
    check(
      `a call above its chat in a window of ${width} by ${height}`,
      { ...inHarbor, screen: { viewport: { width, height } } },
      async (view, call) => {
        const { page } = view;
        await call.start();
        const mark = await call.mark();
        await view.button('Open Chat').first().click();
        await view.sees(view.message(PIER), 'the messages');
        await call.sees(true, 'and the call above them');
        const above = async () => {
          const screen = await call.holder.boundingBox();
          const end = await view.button('End').first().boundingBox();
          const chat = await view.button('Close chat').boundingBox();
          const box = await page.getByTestId('room-composer').boundingBox();
          return (
            screen.y + screen.height <= end.y &&
            end.y + end.height <= chat.y &&
            chat.y + chat.height <= box.y &&
            box.y + box.height <= height
          );
        };
        await eventually(above, true, 'the call, its buttons, the chat');
        await view.sees(page.getByText('Chat', { exact: true }), 'the room is named once');
        // What is written takes its height from both, and hides none of them.
        await view.composer.click();
        for (let line = 0; line < 30; line += 1) {
          await page.keyboard.type(`line ${line}`);
          await page.keyboard.press('Shift+Enter');
        }
        await eventually(above, true, 'a long message');
        await call.sees(true, 'with the call still there');
        await view.sees(view.button('End').first());
        await view.button('Close chat').click();
        await view.seesNot(view.message(PIER));
        await call.sees(true);
        assert.equal(await call.mark(), mark, 'the same call');
      }
    );
  }

  check(
    'the header of a call beside its chat keeps the name and holds what it shows',
    { ...inHarbor, screen: { viewport: { width: 1920, height: 800 } } },
    async (view, call) => {
      const { page } = view;
      await call.start();
      await view.button('Open Chat').click();
      await view.sees(view.message(PIER));
      const read = () =>
        page
          .locator('header')
          .filter({ has: view.title })
          .evaluate((header) => {
            const own = header.getBoundingClientRect();
            const search = header.querySelector('[data-testid="room-header-search"]');
            const parts = [...header.querySelectorAll('button'), search]
              .filter((one) => one && (one === search || !search?.contains(one)))
              .map((one) => one.getBoundingClientRect())
              .filter(({ width }) => width > 0)
              .sort((a, b) => a.left - b.left);
            return {
              over: parts.some(({ left }, index) => index > 0 && left < parts[index - 1].right - 1),
              out: parts.some(
                ({ left, right }) => left < own.left - 0.5 || right > own.right + 0.5
              ),
              bar: !!search,
            };
          });
      const asSmall = view.button('Search in this room');
      for (const width of [1920, 1500, 1440, 1360, 1280, 1200, 1130, 1125]) {
        await page.setViewportSize({ width, height: 800 });
        const bar = width >= 1500;
        await eventually(read, { over: false, out: false, bar }, `at ${width}`);
        assert.equal(await asSmall.count(), bar ? 0 : 1, `one way to search at ${width}`);
        const { width: name } = await view.title.boundingBox();
        assert.ok(name >= 60, `${name} px of the name at ${width}`);
      }
      // Without the chat the header has the whole room again.
      await view.button('Close chat').click();
      await eventually(read, { over: false, out: false, bar: true }, 'the chat closed');
    }
  );

  check(
    'a search sent beside the chat of a call shows its results in its place',
    { ...inHarbor, screen: { viewport: { width: 1600, height: 800 } } },
    async (view, call) => {
      const { page } = view;
      await call.start();
      const mark = await call.mark();
      await view.button('Open Chat').click();
      await view.sees(view.message(PIER));
      await page.getByTestId('room-header-search').locator('input').click();
      await page.keyboard.type('pier');
      await page.keyboard.press('Enter');
      await view.sees(page.getByTestId('search-column'), 'the results');
      assert.equal(await view.button('Close chat').count(), 0);
      await call.sees(true);
      assert.equal(await call.mark(), mark, 'the same call');
    }
  );

  // A message asked for in the room of a call is shown in the call's chat.
  const inThread = (body) => ({
    msgtype: 'm.text',
    body,
    'm.relates_to': { rel_type: 'm.thread', event_id: '$planks' },
  });
  const findable = [
    ['change', HARBOR, { encrypted: true }],
    ['indexRooms', [HARBOR]],
    ['push', HARBOR, message('inside', inThread('Two are cut'), { threadRoot: '$planks' })],
    [
      'setFindings',
      [
        ['$order', { msgtype: 'm.text', body: PIER }],
        ['$inside', inThread('Two are cut')],
      ].map(([id, content], index) => ({
        reactions: [],
        event: {
          event_id: id,
          room_id: HARBOR,
          sender: ADA,
          origin_server_ts: NOW - (index + 1) * 60_000,
          type: 'm.room.message',
          content,
        },
      })),
    ],
  ];
  const openResult = async (view, id) => {
    const row = view.page.locator(`[data-testid="search-result"][data-event-id="${id}"]`);
    await row.getByRole('button', { name: 'Open', exact: true }).click();
  };
  const searchBeside = async (view) => {
    await view.page.getByTestId('room-header-search').locator('input').click();
    await view.page.keyboard.type('pier');
    await view.page.keyboard.press('Enter');
  };
  const searchOnPage = async (view) => {
    await view.button('Search in this room').click();
    await view.page.getByPlaceholder('Search by keyword').fill('pier');
    await view.page.keyboard.press('Enter');
  };
  [
    { what: 'a result beside the call', width: 1600, search: searchBeside, id: '$order' },
    { what: 'a result in a thread', width: 1600, search: searchBeside, id: '$inside' },
    {
      what: 'a result beside the chat',
      width: 1600,
      search: searchBeside,
      id: '$order',
      chat: true,
    },
    {
      what: 'a result where the chat covers the call',
      width: 1100,
      search: searchBeside,
      id: '$order',
    },
    { what: 'a result of the full page', width: 1000, search: searchOnPage, id: '$order' },
    { what: 'one in a thread of the full page', width: 1000, search: searchOnPage, id: '$inside' },
    { what: 'a thread in the list', width: 1600, thread: '$planks', id: '$inside' },
  ].forEach(({ what, width, search, id, chat, thread }) =>
    check(
      `the chat of a call opens at what is asked for: ${what}`,
      { ...inHarbor, world: findable, screen: { viewport: { width, height: 800 } } },
      async (view, call) => {
        const { page } = view;
        // The message itself, not one near it: a chat below its call shows few.
        const words = id === '$inside' ? 'Two are cut' : 'I can order the planks';
        // Asked as an encrypted room is opened for the first time.
        await view.button('Keep off').click();
        await call.start();
        const mark = await call.mark();
        if (chat) {
          await view.button('Open Chat').click();
          await view.sees(view.message(PIER));
        }
        if (thread) {
          await page.locator(`[data-thread-id="${thread}"]`).getByRole('button').first().click();
        } else {
          await search(view);
          await openResult(view, id);
        }
        await view.sees(page.getByTestId('timeline').getByText(words, { exact: true }), words);
        await view.sees(view.button('Close chat'));
        assert.equal(await call.mark(), mark, 'the same call');
        await view.button('Close chat').click();
        await call.sees(true, 'the call again');
        if (search === searchBeside) {
          await view.sees(page.getByTestId('search-column'), 'and the results beside it');
        }
      }
    )
  );

  [
    { what: 'a message', id: '$order', words: PIER },
    { what: 'a message in a thread', id: '$inside', words: 'Two are cut' },
  ].forEach(({ what, id, words }) =>
    check(
      `the chat of a call opens at what a notification tells of: ${what}`,
      { ...inHarbor, world: findable },
      async (view, call) => {
        const { page } = view;
        await view.button('Keep off').click();
        await call.start();
        const mark = await call.mark();
        const press = async (...told) => {
          await call.calls('tells', ...told);
          await eventually(async () => (await call.notified()).length, 1, 'a notification');
          await page.evaluate(() => window.notified[0].onclick());
        };
        await view.row('Trail Notes').click();
        await call.sees(false, 'another room');
        // A message of a room without the call leaves the call's chat as it is.
        await press(GARDEN, '$rain', BRAM, RAIN);
        await view.sees(view.message(RAIN));
        await call.bar.getByRole('button', { name: 'Harbor Plans' }).click();
        await call.sees(true, 'back in the call');
        assert.equal(await view.button('Close chat').count(), 0, 'its chat is still closed');

        await view.row('Trail Notes').click();
        await press(HARBOR, id, ADA, words);
        await view.sees(page.getByTestId('timeline').getByText(words, { exact: true }), words);
        await view.sees(view.button('Close chat'));
        assert.equal(await call.mark(), mark, 'the same call');
      }
    )
  );

  // The pins lie over the chat; a pinned message links to another one of the room.
  const LINK = 'the pier';
  const pinned = [
    ...findable,
    [
      'push',
      HARBOR,
      message('linked', {
        msgtype: 'm.text',
        body: LINK,
        format: 'org.matrix.custom.html',
        formatted_body: `<a href="https://matrix.to/#/${HARBOR}/$order?via=example.org">${LINK}</a>`,
      }),
    ],
    ['change', HARBOR, {}, { pinnedEventIds: ['$linked'] }],
  ];
  [
    {
      what: 'a thread pressed under the rooms',
      words: 'Two are cut',
      press: (page) => page.locator('[data-thread-id="$planks"]').getByRole('button').first(),
      at: /thread=(\$|%24)planks/,
    },
    {
      what: 'a link pressed in them',
      words: PIER,
      press: (page) => page.locator('[data-beside]').getByText(LINK, { exact: true }),
      at: /(\$|%24)order/,
    },
  ].forEach(({ what, words, press, at }) =>
    [true, false].forEach((chat) =>
      check(
        `${what} takes the place of the pins over a call, its chat ${chat ? 'open' : 'closed'}`,
        { ...inHarbor, world: pinned, screen: { viewport: { width: 1920, height: 900 } } },
        async (view, call) => {
          const { page } = view;
          const asked = page.getByTestId('timeline').getByText(words, { exact: true });
          const pins = view.button('Pinned messages, 1');
          await view.button('Keep off').click();
          await call.start();
          const mark = await call.mark();
          if (chat) {
            await view.button('Open Chat').click();
            await view.sees(view.message(PIER));
          }
          await pins.click();
          await eventually(() => pins.getAttribute('aria-pressed'), 'true');
          await view.seesNot(view.message(PIER));
          await press(page).click();
          await view.sees(asked, 'what was asked for');
          await eventually(() => pins.getAttribute('aria-pressed'), 'false');
          assert.match(page.url(), at);
          assert.equal(await call.mark(), mark, 'the same call');
          await view.button('Close chat').click();
          await view.seesNot(asked);
          await call.sees(true, 'the call again');
        }
      )
    )
  );

  check('the chat of a call stays as the window changes', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    await view.button('Open Chat').click();
    await view.message(PIER).waitFor();
    await view.composer.click();
    await view.page.keyboard.type('Half a sentence');
    await view.page.evaluate(() => {
      /** @type {any} */ (window).chat = [
        document.querySelector('[data-testid="timeline"]'),
        document.querySelector('[data-room-composer] [contenteditable]'),
      ];
    });
    const kept = () =>
      view.page.evaluate(() =>
        /** @type {any} */ (window).chat.every((/** @type {Element} */ part) => part.isConnected)
      );
    const chat = view.page.getByTestId('room-composer');
    const wide = view.page.viewportSize();
    assert.equal((await chat.boundingBox()).width, 456, 'beside the call');
    await view.page.setViewportSize({ width: 900, height: wide.height });
    await eventually(async () => (await chat.boundingBox()).width > 456, true, 'in its place');
    assert.ok(await kept(), 'the same chat');
    await view.page.setViewportSize(wide);
    await eventually(async () => (await chat.boundingBox()).width, 456);
    await call.sees(true);
    assert.ok(await kept(), 'and the same again');
    await eventually(() => view.composer.innerText(), 'Half a sentence');
    assert.equal(await call.mark(), mark, 'the call was never loaded anew');
    await view.button('End').first().click();
    await call.over();
    await view.sees(view.message(PIER));
    assert.ok(await kept(), 'it stays as the call ends');
  });

  check('the members and the chat of a call take turns', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    const list = view.page.getByTestId('members-drawer');
    const members = view.button('Members');
    const chat = view.button('Chat');
    const lit = async () =>
      Promise.all([members, chat].map((one) => one.getAttribute('aria-pressed')));
    await view.sees(list);
    assert.deepEqual(await lit(), ['true', 'false']);
    await chat.click();
    await view.sees(view.message(PIER));
    await list.waitFor({ state: 'detached' });
    assert.deepEqual(await lit(), ['false', 'true'], 'only what is there');
    await members.click();
    await view.sees(list, 'the members in the place of the chat');
    await view.message(PIER).waitFor({ state: 'detached' });
    assert.deepEqual(await lit(), ['true', 'false']);
    // Closed before the chat was opened, they stay closed after it.
    await members.click();
    await list.waitFor({ state: 'detached' });
    await chat.click();
    await view.sees(view.message(PIER));
    await view.button('Close chat').click();
    await view.message(PIER).waitFor({ state: 'detached' });
    assert.deepEqual(await lit(), ['false', 'false']);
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
    await call.bar.getByRole('button', { name: 'Mute Microphone' }).click();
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
      await view.sees(view.page.getByText('Checking whether your homeserver supports calls…'));
      assert.equal(
        await view.page.getByText('support starting calls', { exact: false }).count(),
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
        view.page.getByText('Your homeserver doesn’t support starting calls.', { exact: false })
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
    const elsewhere = view.page.getByText('End the call in your other window before joining here.');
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
      'End the call in your other window before starting one here.'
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

  // Over an on-screen keyboard the call above its chat is low: the notice, in the call and over the
  // bar, comes where its buttons were.
  check(
    'a press on its way to a button of a low call gives out nothing as a notice comes',
    {
      ...inHarbor,
      ...onScreen(960, 600),
      phone: true,
      screen: { viewport: { width: 960, height: 600 } },
    },
    async (view, call) => {
      const { page } = view;
      await call.calls('inCall', HARBOR, [ADA, BRAM, DOV]);
      await call.start('Join Call');
      await view.button('Open Chat').first().tap();
      await view.sees(view.message(PIER));
      await view.composer.tap();
      await page.setViewportSize({ width: 960, height: 320 });
      await page.waitForTimeout(700);
      const pressed = page.evaluate(
        () =>
          new Promise((resolve) => {
            const all = new Set();
            let until = Infinity;
            const look = (now) => {
              document
                .querySelectorAll('[data-testid="replaced-while-calling"] button')
                .forEach((one) => {
                  if (one.textContent !== 'Share Anyway' || all.has(one)) return;
                  all.add(one);
                  one.click();
                  until = Math.min(until, now + 700);
                });
              if (now < until) requestAnimationFrame(look);
              else resolve(all.size);
            };
            requestAnimationFrame(look);
          })
      );
      await view.world('setReplaced', HARBOR, [DOV]);
      await pressed;
      assert.deepEqual(await view.asked('user.giveUpVerification'), []);

      // The keyboard closes, and what stands there comes to another place.
      const moved = page.evaluate(
        () =>
          new Promise((resolve) => {
            const share = () =>
              Array.from(document.querySelectorAll('button')).find(
                (one) => one.textContent === 'Share Anyway'
              );
            const { top } = share().getBoundingClientRect();
            const look = () => {
              const now = share()?.getBoundingClientRect().top;
              if (now === undefined || Math.abs(now - top) < 5) requestAnimationFrame(look);
              // Once it is drawn there.
              else
                requestAnimationFrame(() => {
                  share().click();
                  resolve(now - top);
                });
            };
            look();
          })
      );
      await page.setViewportSize({ width: 960, height: 600 });
      assert.ok(Math.abs(await moved) >= 5);
      await page.waitForTimeout(700);
      assert.deepEqual(await view.asked('user.giveUpVerification'), [], 'nor as it moves');
      await view.button('Share Anyway').last().tap();
      await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
    }
  );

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
    assert.equal(await view.page.getByText('Couldn’t connect to the call in').count(), 0);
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
    await question.getByRole('button', { name: 'Cancel', exact: true }).click();
    await call.over();
    await call.calls('refuse', 'bad_request', refused);
    await eventually(() => view.button('Start Call').isDisabled(), false);
    await pressAsItComes(
      view.page,
      'Join Anyway',
      `[...document.querySelectorAll('button')].find((one) => (one.getAttribute('aria-label') ?? one.textContent.trim()) === 'Start Call').click()`
    );
    await view.page.waitForTimeout(400);
    assert.deepEqual(await view.asked('user.giveUpVerification'), [], 'not as it comes');
    await call.calls('refuse');
    await pressSettled(question.getByRole('button', { name: 'Join Anyway', exact: true }));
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
      // A press as it comes was not meant for it.
      await view.page.waitForTimeout(400);
      await line.getByRole('button', { name: 'Share Anyway', exact: true }).click();
      await view.askedFor('user.giveUpVerification', { userIds: [DOV] });
      await line.waitFor({ state: 'detached' });
      assert.equal(await call.mark(), mark, 'it was one call all along');
    }
  );

  check('a call that cannot start says so', inHarbor, async (view, call) => {
    const trouble = view.page
      .getByText('Couldn’t connect to the call in Harbor Plans. Try again in a moment.')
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
    const trouble = view.page.getByText('You were disconnected from the call in Harbor Plans.', {
      exact: false,
    });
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
    assert.equal(await view.page.getByText('You were disconnected', { exact: false }).count(), 0);
  });

  check('a call that does not get through is tried three times', inHarbor, async (view, call) => {
    await call.plan({ failures: 3 });
    await view.button('Start Call').click();
    await view.sees(view.page.getByText('Couldn’t connect. Retrying…').first());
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

  check('a call that failed stays until it is closed', inHarbor, async (view, call) => {
    await call.plan({ failures: 3 });
    await view.button('Start Call').click();
    const failed = call.bar.getByText(/^Call failed after 3 attempts/);
    await view.sees(call.bar.getByText('Cancel'));
    // The backend lets go of the first try, which takes nothing from the next.
    await call.calls('end');
    await view.sees(failed);
    assert.equal((await call.calls('starts')).length, 3);
    await call.calls('end');
    await view.page.waitForTimeout(200);
    await view.sees(failed);
    assert.equal(
      await view.page.getByText('Couldn’t connect to the call in', { exact: false }).count(),
      0
    );
    await call.bar.getByText('Close').click();
    await call.over();
  });

  /** The screen of a call as a page that says only `messages`, given `patience` ms to come up. */
  const unlike =
    (patience, ...messages) =>
    async ({ context }) => {
      await context.route('**/public/element-call/index.html**', (route) =>
        route.fulfill({
          contentType: 'text/html',
          body: `<script>
            const widgetId = new URLSearchParams(location.search).get('widgetId');
            ${JSON.stringify(messages)}.forEach(([action, data]) => parent.postMessage(
              { api: 'fromWidget', widgetId, requestId: action, action, data }, location.origin));
          </script>`,
        })
      );
      await context.addInitScript((given) => {
        window.setTimeout = new Proxy(window.setTimeout, {
          apply: (later, page, [run, wait, ...rest]) =>
            later.call(page, run, wait === 15_000 ? given : wait, ...rest),
        });
      }, patience);
    };

  check(
    'a call whose screen does not come up is given up',
    { ...inHarbor, first: unlike(300) },
    async (view, call) => {
      await view.button('Start Call').click();
      await view.sees(
        view.page.getByText('Couldn’t connect to the call in', { exact: false }).last()
      );
      await call.over();
      assert.equal((await call.calls('starts')).length, 1, 'and is not tried again');
    }
  );

  check(
    'a call that fails at once is not given up as well',
    { ...inHarbor, first: unlike(3_000, ['set_always_on_screen', { value: false }]) },
    async (view, call) => {
      await view.button('Start Call').click();
      await view.sees(call.bar.getByText('Call failed after 3 attempts'));
      await view.page.waitForTimeout(3_200);
      await view.sees(call.bar.getByText('Call failed after 3 attempts'));
      await call.bar.getByText('Close').click();
      await call.over();
    }
  );

  check('what is muted stays muted in the next try', inHarbor, async (view, call) => {
    const fail = () => call.on((screen) => screen.fail('Call service refused'));
    const nth = (count) =>
      eventually(async () => (await call.calls('starts')).length, count, `start ${count}`);
    await call.plan({ connects: false });
    await call.start();
    await view.button('Mute Microphone').first().click();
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
    await view.sees(view.button('Unmute Microphone').first());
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
      await view.button('Mute Microphone').first().click();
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
