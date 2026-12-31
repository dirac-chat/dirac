// Calls on a phone, worked with a finger, in the whole app on the mock backend
// with a stand-in for the screen of a call: the call instead of the room, its
// chat instead of it, the list and other rooms during a call, and a ring.
// `call-layers` has what lies over what.
import assert from 'node:assert/strict';
import { ADA, ADA_CHAT, DECK, HARBOR, callSuite, eventually } from './support/callView.mjs';

const PIER = 'See you at the pier';
const RAIN = 'Rain is due tonight';
const inHarbor = { at: `/home/${HARBOR}/`, phone: true };
const inDeck = { at: `/home/${DECK}/`, phone: true };

/** The size of the screen, which stays as the window gets another one: Playwright changes both. */
const onScreen = (width, height) => ({
  first: ({ context }) =>
    context.addInitScript(
      (sides) =>
        Object.entries(sides).forEach(([side, px]) =>
          Object.defineProperty(Screen.prototype, side, { configurable: true, get: () => px })
        ),
      { width, height }
    ),
});

/**
 * The Android app around the page, as far as a call is concerned: it hears of the call
 * (`window.phoneShell.told`), and says whether a phone call holds it (`phoneShell.phoneCall(true)`), also
 * of each call as it begins. `phoneShell.given` has the state of every microphone and camera the
 * browser ever gave.
 */
const playShell = () => {
  if (window !== window.top) {
    // The frame of a call: what it gets of the devices is kept where the page's shell is.
    const { phoneShell: shell } = window.top;
    if (!shell || !navigator.mediaDevices) return;
    Reflect.set(navigator.mediaDevices, 'getUserMedia', async ({ audio, video }) => {
      const tracks = [audio && 'audio', video && 'video'].filter(Boolean).map((kind) => {
        const track = { kind, live: true, stop: () => Object.assign(track, { live: false }) };
        shell.given.push(track);
        return track;
      });
      return { getTracks: () => tracks };
    });
    return;
  }
  const callbacks = new Map();
  const listeners = new Map();
  const shell = { told: [], given: [], held: false, ask: undefined, phoneCall: undefined };
  let call;
  let requests = 0;
  const ask = (what) => {
    if (!call) return;
    requests += 1;
    listeners.forEach((listener) => {
      callbacks.get(listener.id)({
        index: listener.sent,
        message: { request: requests, call, what },
      });
      listener.sent += 1;
    });
  };
  shell.ask = ask;
  const state = () => ask(shell.held ? 'hold' : 'resume');
  shell.phoneCall = (held) => {
    shell.held = held;
    state();
  };
  const answers = {
    'plugin:call|register_listener': ({ event, handler }) => {
      if (event === 'asked') listeners.set(handler.id, { id: handler.id, sent: 0 });
    },
    'plugin:call|remove_listener': ({ channelId }) => listeners.delete(channelId),
    'plugin:call|set_call': ({ call: now }) => {
      shell.told.push(now);
      if (now.id === call) return;
      call = now.id;
      state();
    },
    'plugin:call|end_call': ({ id }) => {
      shell.told.push({ ended: id });
      if (id === call) call = undefined;
    },
    'plugin:call|outputs': () => ({ outputs: [] }),
    'plugin:notifier|take_tap': () => ({}),
    'plugin:notifier|state': () => ({ permission: 'granted', enabled: true, blocked: [] }),
    'plugin:notifier|downgraded_pushes': () => ({ count: 0, times: [] }),
    'plugin:connectivity|is_metered': () => ({ metered: false }),
  };
  Object.assign(window, {
    phoneShell: shell,
    __TAURI_INTERNALS__: {
      metadata: { currentWindow: { label: 'main' }, currentWebview: { label: 'main' } },
      transformCallback: (callback) => {
        callbacks.set(callbacks.size + 1, callback);
        return callbacks.size;
      },
      unregisterCallback: (id) => callbacks.delete(id),
      convertFileSrc: (path) => path,
      invoke: async (name, args) => answers[name]?.(args) ?? null,
    },
  });
};
const inApp = {
  ...inHarbor,
  settings: { mediaAutoLoad: 'always', mediaAutoLoadDecided: true },
  first: ({ context }) => context.addInitScript(playShell),
};
/** What a person has around a call in the Android app. */
const phoneOf = (view, call) => ({
  phoneCall: (held) => view.page.evaluate((now) => window.phoneShell.phoneCall(now), held),
  /** What the user does in the call's notification. */
  ask: (what) => view.page.evaluate((now) => window.phoneShell.ask(now), what),
  /** The last the shell heard of the call. */
  told: () => view.page.evaluate(() => window.phoneShell.told.at(-1)),
  /** The devices that run now, and how many the browser ever gave. */
  given: () =>
    view.page.evaluate(() => ({
      live: window.phoneShell.given.filter(({ live }) => live).map(({ kind }) => kind),
      ever: window.phoneShell.given.length,
    })),
  fail: () => call.on((screen) => screen.fail('Call service refused')),
  nth: (count) =>
    eventually(async () => (await call.calls('starts')).length, count, `start ${count}`),
  notice: view.page.getByTestId('held-call'),
});

await callSuite((check) => {
  check('a call takes the page, with all its buttons on it', inHarbor, async (view, call) => {
    await call.start();
    await call.sees(true);
    await view.seesNot(view.message(PIER));
    await eventually(() => call.bar.count(), 0, 'no second set of buttons');
    const { width } = view.page.viewportSize();
    for (const name of [
      'Mute Microphone',
      'Turn Off Sound',
      'Turn On Camera',
      'Open Chat',
      'Call options',
      'End',
    ]) {
      const box = await view.button(name).first().boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `${name} is on the page`);
      await view.sees(view.button(name).first());
    }
    await view.button('Mute Microphone').tap();
    await call.devicesAre(false, false, true, 'muted');
    await view.button('End').tap();
    await call.over();
    await view.sees(view.message(PIER));
  });

  check('the bar stands under other rooms and leads back', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    await view.button('Back').tap();
    await view.row('Garden Club').tap();
    await view.sees(view.message(RAIN));
    await view.sees(call.bar.getByRole('button', { name: 'Harbor Plans' }));
    await call.bar.getByRole('button', { name: 'Mute Microphone' }).tap();
    await call.devicesAre(false, false, true, 'muted in the bar');
    await call.bar.getByRole('button', { name: 'Harbor Plans' }).tap();
    await call.sees(true);
    assert.equal(await call.mark(), mark);
    await view.button('Back').tap();
    await view.row('Garden Club').tap();
    await call.bar.getByRole('button', { name: 'End', exact: true }).tap();
    await call.over();
  });

  check('with the chat over the call, the bar says it goes on', inHarbor, async (view, call) => {
    await call.start();
    const mark = await call.mark();
    await view.button('Open Chat').tap();
    await view.sees(view.message(PIER));
    await call.sees(false, 'the chat has its place');
    const end = call.bar.getByRole('button', { name: 'End', exact: true });
    await view.sees(end, 'the call can be ended');
    await call.bar.getByRole('button', { name: 'Mute Microphone' }).tap();
    await call.devicesAre(false, false, true, 'and muted');
    // What is written stands above the bar.
    const box = await view.composer.boundingBox();
    assert.ok(box.y + box.height <= (await call.bar.boundingBox()).y);
    await view.button('Close chat').tap();
    await call.sees(true, 'the call is back');
    await eventually(() => call.bar.count(), 0);
    assert.equal(await call.mark(), mark);
    await view.button('Open Chat').tap();
    await end.tap();
    await call.over();
    await view.sees(view.message(PIER));
  });

  check(
    'a phone turned with its keyboard open keeps the chat alone',
    { ...inHarbor, ...onScreen(412, 915) },
    async (view, call) => {
      const { page } = view;
      await page.setViewportSize({ width: 412, height: 915 });
      await call.start();
      const mark = await call.mark();
      await view.button('Open Chat').tap();
      await view.sees(view.message(PIER));
      await view.composer.tap();
      // The keyboard upright, a moment without it, the keyboard on its side, and closed.
      for (const [width, height] of [
        [412, 579],
        [915, 388],
        [915, 200],
        [915, 412],
      ]) {
        await page.setViewportSize({ width, height });
        await page.waitForTimeout(120);
        await call.sees(false, `no call over the chat at ${width} by ${height}`);
      }
      await view.sees(view.message(PIER));
      assert.equal(await call.mark(), mark);
    }
  );

  // The keyboard makes the window of an Android tablet lower: 8 inches, upright and on its side.
  for (const [width, height, keyboard] of [
    [800, 1280, 420],
    [960, 600, 280],
  ]) {
    check(
      `the keyboard leaves a call above its chat at ${width} by ${height}`,
      { ...inHarbor, ...onScreen(width, height), screen: { viewport: { width, height } } },
      async (view, call) => {
        const { page } = view;
        await call.start();
        const mark = await call.mark();
        await view.button('Open Chat').first().tap();
        await view.sees(view.message(PIER));
        await call.sees(true, 'the call above it');
        await view.composer.tap();
        const shown = height - keyboard;
        await page.setViewportSize({ width, height: shown });
        const placed = async () => {
          const end = await view.button('End').first().boundingBox();
          const box = await view.composer.boundingBox();
          return !!end && end.y >= 0 && end.y + end.height <= box.y && box.y + box.height <= shown;
        };
        await eventually(placed, true, 'the buttons over the message box');
        const { height: left } = await call.holder.boundingBox();
        assert.ok(left >= 24, `${left} px of the call`);
        await page.keyboard.type('Can you hear me?');
        await eventually(() => view.composer.innerText(), 'Can you hear me?');
        await page.setViewportSize({ width, height });
        await call.sees(true, 'the keyboard is gone');
        await view.sees(view.button('Close chat'), 'and the headers are back');
        assert.equal(await call.mark(), mark, 'the same call');
      }
    );
  }

  check('the bar keeps clear of the system’s own', inApp, async (view, call) => {
    // How far Android's bars reach, as the app says it: gestures, three buttons, three buttons beside
    // the page, and none of it below while the keyboard is open.
    const EDGES = {
      gestures: { bottom: 24, left: 0, right: 0 },
      buttons: { bottom: 48, left: 0, right: 0 },
      sideways: { bottom: 0, left: 32, right: 48 },
      keyboard: { bottom: 0, left: 0, right: 0 },
    };
    const phone = phoneOf(view, call);
    const { page } = view;
    const { width, height } = page.viewportSize();
    const stands = async (what, buttons) => {
      /* eslint-disable no-restricted-syntax, no-await-in-loop */
      for (const [name, edges] of Object.entries(EDGES)) {
        await page.evaluate((sides) => {
          Object.entries(sides).forEach(([side, size]) => {
            // As the body sets them again for itself on Android.
            document.documentElement.style.setProperty(`--safe-area-${side}`, `${size}px`);
            document.body.style.setProperty(`--safe-area-${side}`, `${size}px`);
          });
        }, edges);
        const boxes = await Promise.all(buttons.map((button) => button.boundingBox()));
        boxes.forEach((box) => {
          const told = `${what}, ${name}: ${JSON.stringify(box)}`;
          assert.ok(box.y + box.height <= height - edges.bottom, `clear of the bottom: ${told}`);
          assert.ok(box.x >= edges.left, `clear of the left: ${told}`);
          assert.ok(box.x + box.width <= width - edges.right, `clear of the right: ${told}`);
        });
        // The room at the edge is taken once, by the bar, and not above it as well.
        const layout = await page.getByTestId('client-layout').boundingBox();
        const content = await page.getByTestId('client-content').evaluate((layer) => {
          const { paddingBottom } = getComputedStyle(layer);
          return parseFloat(paddingBottom);
        });
        assert.equal(content, 0, `${what}, ${name}: nothing is left free above the bar`);
        const foot = await call.bar.boundingBox();
        assert.equal(Math.round(layout.y + layout.height), Math.round(foot.y), `${what}, ${name}`);
        assert.equal(Math.round(foot.y + foot.height), height, `${what}, ${name}: to the edge`);
      }
      /* eslint-enable no-restricted-syntax, no-await-in-loop */
    };
    await call.plan({ asks: true });
    await call.start();
    await view.button('Open Chat').tap();
    await view.sees(view.message(PIER));
    const buttons = ['Mute Microphone', 'End'].map((name) =>
      call.bar.getByRole('button', { name, exact: true })
    );
    await stands('under the chat', buttons);
    await phone.phoneCall(true);
    await view.sees(phone.notice);
    await stands('with the notice of a hold', [
      phone.notice,
      call.bar.getByRole('button', { name: 'End', exact: true }),
    ]);
    // Beside each other as well: on Android the root keeps the edge, on an iPad the bar does.
    await page.setViewportSize({ width: 1000, height: 700 });
    await page.getByTestId('client-content').waitFor({ state: 'detached' });
    const wide = async (what) => {
      const end = await call.bar.getByRole('button', { name: 'End', exact: true }).boundingBox();
      const rail = await page
        .getByTestId('client-rail')
        .evaluate((one) => getComputedStyle(one).paddingBottom);
      assert.ok(end.y + end.height <= 700 - 24, `${what}: ${JSON.stringify(end)}`);
      assert.equal(rail, '0px', `${what}: nothing is left free above the bar`);
    };
    await page.evaluate(() => {
      document.body.style.setProperty('--safe-area-bottom', '24px');
      document.body.dataset.platform = 'android';
    });
    await wide('a tablet');
    await page.evaluate(() => {
      delete document.body.dataset.platform;
    });
    await wide('an iPad');
    await page.setViewportSize({ width, height });
    await page.getByTestId('client-content').waitFor({ state: 'attached' });
    // Without a bar the page reaches down to the edge itself.
    await call.bar.getByRole('button', { name: 'End', exact: true }).tap();
    await call.over();
    await page.evaluate(() => {
      document.body.style.setProperty('--safe-area-bottom', '24px');
    });
    const left = await page
      .getByTestId('client-content')
      .evaluate((layer) => getComputedStyle(layer).paddingBottom);
    assert.equal(left, '24px');
  });

  check('a call rings on a phone', inHarbor, async (view, call) => {
    await call.calls('ring', ADA_CHAT, ADA);
    await view.sees(call.ring);
    const box = await call.ring.boundingBox();
    const { width } = view.page.viewportSize();
    assert.ok(box.x >= 0 && box.x + box.width <= width, 'the card is on the page');
    await call.ring.getByRole('button', { name: 'Voice' }).tap();
    await call.joined();
    await call.sees(true);
    await eventually(() => view.title.innerText(), 'Ada Quill');
  });

  check('a voice room is joined by its button alone', inDeck, async (view, call) => {
    // The list lies over the room; its row leads back, and starts nothing.
    await view.sees(view.button('Join'));
    await view.button('Back').tap();
    await view.sees(view.row('Voice Deck'));
    await view.seesNot(view.button('Join'));
    await view.page.waitForTimeout(350);
    await view.row('Voice Deck').tap();
    await view.sees(view.button('Join'));
    assert.deepEqual(await call.calls('starts'), []);

    await call.join();
    await call.sees(true);
    await view.button('End').tap();
    await call.over();
    await view.sees(view.button('Join'));
  });

  check('a phone call between two tries leaves the call as it was', inApp, async (view, call) => {
    const phone = phoneOf(view, call);
    await call.plan({ connects: false, asks: true });
    await call.start();
    await call.devicesAre(true, false, true, 'at first');
    await phone.fail();
    await phone.phoneCall(true);
    await phone.phoneCall(false);
    await phone.nth(2);
    await call.devicesAre(true, false, true, 'in the second try');
    assert.equal(await phone.notice.count(), 0);
    assert.equal((await phone.told()).muted, false);
    // And who was muted, in the notification while the page only says it retries, is not heard.
    await phone.ask('mute');
    await call.devicesAre(false, false, true, 'muted');
    await phone.fail();
    await phone.phoneCall(true);
    await phone.phoneCall(false);
    await phone.nth(3);
    await call.devicesAre(false, false, true, 'muted in the third');
    assert.equal((await phone.told()).muted, true);
  });

  check('a try during a phone call begins without devices', inApp, async (view, call) => {
    const phone = phoneOf(view, call);
    await call.plan({ connects: false, asks: true });
    await call.start();
    await call.devicesAre(true, false, true, 'at first');
    await phone.fail();
    await phone.phoneCall(true);
    const before = (await phone.given()).ever;
    await call.plan({ asks: true });
    await phone.nth(2);
    await call.devicesAre(false, false, false, 'nothing is on');
    await view.sees(phone.notice);
    assert.equal((await phone.given()).ever, before, 'it got no device at any moment');
    assert.equal((await phone.told()).muted, false, "the user's choice is kept");
    await phone.phoneCall(false);
    await call.devicesAre(true, false, true, 'as it was');
    await eventually(async () => (await phone.given()).ever, before + 1, 'and is heard');
    await view.seesNot(phone.notice);
  });

  check('a call that breaks off during a phone call comes back', inApp, async (view, call) => {
    const phone = phoneOf(view, call);
    await call.plan({ asks: true });
    await call.start();
    await call.devicesAre(true, false, true, 'at first');
    await phone.phoneCall(true);
    await call.devicesAre(false, false, false, 'held');
    await view.sees(phone.notice);
    await phone.fail();
    await eventually(async () => 'ended' in (await phone.told()), true, 'the shell keeps no call');
    await view.seesNot(phone.notice);
    // No one is told when this phone call ends: there is no call for it.
    await phone.phoneCall(false);
    await (await call.screen()).getByRole('button', { name: 'Reconnect' }).click();
    await phone.nth(2);
    await call.devicesAre(true, false, true, 'heard again');
    assert.equal(await phone.notice.count(), 0);

    // Reconnected while the phone call lasts, it waits for its end.
    await phone.phoneCall(true);
    await call.devicesAre(false, false, false, 'held again');
    await phone.fail();
    await eventually(async () => 'ended' in (await phone.told()), true, 'none again');
    const before = (await phone.given()).ever;
    await (await call.screen()).getByRole('button', { name: 'Reconnect' }).click();
    await phone.nth(3);
    await call.devicesAre(false, false, false, 'still held');
    await view.sees(phone.notice);
    assert.equal((await phone.given()).ever, before, 'it got no device at any moment');
    await phone.phoneCall(false);
    await call.devicesAre(true, false, true, 'heard once it is over');
  });

  check('who mutes right before a phone call stays muted', inApp, async (view, call) => {
    const phone = phoneOf(view, call);
    // The call never says what became of the microphone.
    await call.plan({ reports: false });
    await call.start();
    await view.button('Mute Microphone').first().click();
    await phone.phoneCall(true);
    await eventually(async () => (await call.devices()).sound, false, 'held');
    await phone.phoneCall(false);
    await call.devicesAre(false, false, true, 'muted still');
    await eventually(async () => (await phone.told()).muted, true, 'the shell knows');
  });
});
