// Drives the room view of the real app against a real homeserver: reading a
// room, and writing in it. Like the `app` suite it needs a homeserver and
// accounts; see the README.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { launchBackendBrowser } from './support/backendBrowser.mjs';
import {
  device,
  eventually,
  keepLinkPreviewsOff,
  png,
  waitForLinkPreviewsOff,
} from './support/homeserver.mjs';
import { apart } from './support/pressTwice.mjs';
import { closeSettings, flipSetting, openSettings, settingRow } from './support/openSettings.mjs';

const base = process.env.BACKEND_TEST_URL ?? 'http://127.0.0.1:8096';
const homeserver = process.env.DIRAC_TEST_HOMESERVER;
const accounts = JSON.parse(process.env.DIRAC_TEST_ACCOUNTS ?? '[]');
if (!homeserver || accounts.length < 2) {
  console.log('skipped: DIRAC_TEST_HOMESERVER and two DIRAC_TEST_ACCOUNTS are not set');
  process.exit(0);
}

const browserName = process.env.BACKEND_TEST_BROWSER ?? 'msedge';
const browser = await launchBackendBrowser(browserName);

const loginUrl = `${base}/#/login/${encodeURIComponent(homeserver)}/`;
const PATIENCE = { timeout: 60_000 };
/** How many messages the long room holds: more than one page of history. */
const HISTORY = 130;

const errors = [];
const consoleLines = [];

const run = async (page) => {
  const me = await device(homeserver, accounts[0]);
  const friend = await device(homeserver, accounts[1]);

  // A room with some history from both sides, made before the app starts.
  const talk = await me.createRoom({ name: 'Talk', preset: 'public_chat', topic: 'Anything' });
  // The room has an emoji pack, whose picture the device keeps.
  const packPicture = await me.upload(png(16, [0, 120, 255]));
  await me.put(`/rooms/${encodeURIComponent(talk)}/state/im.ponies.room_emotes/kept`, {
    pack: { display_name: 'Kept' },
    images: { wave: { url: packPicture } },
  });
  await friend.join(talk);
  const morning = await friend.send(talk, 'morning');
  const hello = await me.send(talk, 'hello there');
  const question = await friend.send(talk, 'did the build finish?');

  // And a long one, to page through.
  const archive = await me.createRoom({ name: 'Archive', preset: 'public_chat' });
  const entryIds = [];
  for (let index = 1; index <= HISTORY; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    entryIds.push(await me.send(archive, `entry ${index}`));
  }
  // The last message answers one from long before.
  await me.sendEvent(archive, 'm.room.message', {
    msgtype: 'm.text',
    body: 'a look back',
    'm.relates_to': { 'm.in_reply_to': { event_id: entryIds[2] } },
  });

  // The thread has more replies than the initial view and its automatic
  // backfill can hold, even when the homeserver returns a short first page.
  const debate = await me.createRoom({ name: 'Debate', preset: 'public_chat' });
  await friend.join(debate);
  const aside = await friend.send(debate, 'an aside before the discussion');
  const motion = await friend.send(debate, 'a long discussion');
  const inMotion = (eventId) => ({
    rel_type: 'm.thread',
    event_id: motion,
    is_falling_back: eventId === motion,
    'm.in_reply_to': { event_id: eventId },
  });
  const points = [];
  for (let index = 0; index < 200; index += 1) {
    points.push(
      // eslint-disable-next-line no-await-in-loop
      await friend.sendEvent(debate, 'm.room.message', {
        msgtype: 'm.text',
        body: `point ${index}`,
        'm.relates_to': inMotion(motion),
      })
    );
  }
  await friend.sendEvent(debate, 'm.room.message', {
    msgtype: 'm.text',
    body: 'back to the first point',
    'm.relates_to': inMotion(points[0]),
  });
  await friend.sendEvent(debate, 'm.room.message', {
    msgtype: 'm.text',
    body: 'as the aside said',
    'm.relates_to': inMotion(aside),
  });

  await page.goto(loginUrl);
  await page.locator('input[name="usernameInput"]').fill(accounts[0].user);
  await page.locator('input[name="passwordInput"]').fill(accounts[0].password);
  await page.getByRole('button', { name: 'Sign In', exact: true }).click();

  const timeline = page.getByTestId('timeline');
  const message = (text) => timeline.locator('[data-item-id]').filter({ hasText: text });
  const composer = page.locator('[data-editable-name="RoomInput"]');

  // Opening the room shows its history in order, under the room's name.
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Talk', { exact: true }).waitFor(PATIENCE);
  await message('did the build finish?').waitFor(PATIENCE);
  // The newest message is there first; the ones before it load right after.
  await message('morning').waitFor(PATIENCE);
  const shown = await timeline.locator('[data-item-id]').allInnerTexts();
  const order = ['morning', 'hello there', 'did the build finish?'].map((text) =>
    shown.findIndex((row) => row.includes(text))
  );
  assert.ok(
    order.every((index) => index >= 0),
    `history is missing: ${order}`
  );
  assert.deepEqual(
    order,
    [...order].sort((a, b) => a - b)
  );

  // A message from someone else arrives while the room is open.
  await friend.send(talk, 'still waiting on it');
  await message('still waiting on it').waitFor(PATIENCE);

  // A message written here is sent: it shows at once, and the other side
  // receives it.
  await composer.click();
  await page.keyboard.type('it finished a minute ago');
  await page.keyboard.press('Enter');
  await message('it finished a minute ago').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) => event.content?.body === 'it finished a minute ago' && event.sender === me.userId
    )
  );
  // The composer is empty again; only its placeholder shows.
  assert.ok(!(await composer.innerText()).includes('it finished'));

  // A reply names what it answers, here and on the wire.
  await message('did the build finish?').hover();
  await message('did the build finish?')
    .getByRole('button', { name: 'Reply', exact: true })
    .click();
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  await page.keyboard.type('yes, all green');
  await page.keyboard.press('Enter');
  const reply = message('yes, all green');
  await reply.waitFor(PATIENCE);
  await reply.locator(`[data-event-id="${question}"]`).getByText('did the build finish?').waitFor();
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) =>
        event.content?.body === 'yes, all green' &&
        event.content['m.relates_to']?.['m.in_reply_to']?.event_id === question
    )
  );

  // An edit replaces the text and marks the message as edited.
  const mine = message('it finished a minute ago');
  await mine.hover();
  await mine.getByRole('button', { name: 'Edit message' }).click();
  const editor = timeline.locator('[contenteditable="true"]');
  // The editor opens, then takes the message's text: selected before that,
  // nothing is, and what is typed goes after the text (2026-12-20, twice).
  const editorSays = (text) =>
    eventually(async () => (await editor.innerText()).trim() === text, PATIENCE);
  const rewrite = async (from, to) => {
    await editor.waitFor();
    await editorSays(from);
    await editor.click();
    await page.keyboard.press('ControlOrMeta+A');
    await page.keyboard.type(to);
    await editorSays(to);
    await page.keyboard.press('Enter');
  };
  await rewrite('it finished a minute ago', 'it finished two minutes ago');
  await message('it finished two minutes ago').getByText('(edited)').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) =>
        event.content?.['m.new_content']?.body === 'it finished two minutes ago' &&
        event.content['m.relates_to']?.rel_type === 'm.replace'
    )
  );

  // A reaction from someone else shows as a chip; pressing it adds ours.
  const cheered = (await friend.latest(talk, 20)).find(
    (event) => event.content?.body === 'yes, all green'
  ).event_id;
  await friend.sendEvent(talk, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: cheered, key: '🎉' },
  });
  const chip = reply.locator('[data-reaction-key="🎉"]');
  await chip.waitFor(PATIENCE);
  await chip.click();
  await reply.locator('[data-reaction-key="🎉"][aria-pressed="true"]').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).some((event) => event.type === 'm.reaction' && event.sender === me.userId)
  );

  // Two pictures of packs on the device went unused for a month: the room's
  // pack still shows one, no pack refers to the other.
  const forgottenPicture = 'mxc://example.org/forgotten-picture';
  const keptPictures = () =>
    page.evaluate(async () => {
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('dirac-pack-media');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const keys = await new Promise((resolve, reject) => {
        const request = db.transaction('metadata').objectStore('metadata').getAllKeys();
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      db.close();
      return keys;
    });
  await page.evaluate(
    async ({ keys, bytes }) => {
      // Runs in the page, where the dev server serves the module at this path.
      // eslint-disable-next-line import/no-absolute-path
      const store = await import('/src/app/utils/pack-media-store.ts');
      const picture = new Blob([new Uint8Array(bytes)], { type: 'image/png' });
      const written = await Promise.all(keys.map((key) => store.putPackMedia(key, picture)));
      if (!written.every(Boolean)) throw new Error(`not stored: ${written}`);
      const db = await new Promise((resolve, reject) => {
        const request = indexedDB.open('dirac-pack-media');
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
      });
      const tx = db.transaction(['metadata', 'media'], 'readwrite');
      ['metadata', 'media'].forEach((name) => {
        const entries = tx.objectStore(name);
        keys.forEach((key) => {
          const request = entries.get(key);
          request.onsuccess = () => {
            const entry = request.result;
            if (entry && typeof entry === 'object' && 'lastUsed' in entry) {
              entries.put({ ...entry, lastUsed: Date.now() - 30 * 24 * 60 * 60 * 1000 }, key);
            }
          };
        });
      });
      await new Promise((resolve, reject) => {
        tx.oncomplete = resolve;
        tx.onerror = () => reject(tx.error);
      });
      db.close();
    },
    { keys: [packPicture, forgottenPicture], bytes: [...png(16, [0, 120, 255])] }
  );
  assert.ok((await keptPictures()).includes(forgottenPicture));

  // The emoji the account reacts with most lead the message toolbar and the
  // top of a message's menu; joining someone else's reaction counted too.
  const reactedWith = (eventId, key, shortcode) =>
    eventually(async () =>
      (await friend.latest(talk, 30)).some(
        (event) =>
          event.type === 'm.reaction' &&
          event.sender === me.userId &&
          event.content['m.relates_to']?.event_id === eventId &&
          event.content['m.relates_to']?.key === key &&
          (shortcode === undefined || event.content.shortcode === shortcode)
      )
    );
  // An open menu, apart from the quick reactions on the message behind it.
  const inMenu = page.locator('#portalContainer');
  await message('morning').hover();
  const quick = message('morning').getByRole('button', { name: 'React with tada', exact: true });
  await quick.waitFor(PATIENCE);
  await quick.click();
  await message('morning')
    .locator('[data-reaction-key="🎉"][aria-pressed="true"]')
    .waitFor(PATIENCE);
  await reactedWith(morning, '🎉');
  await message('hello there').hover();
  await message('hello there').getByRole('button', { name: 'Message options' }).click();
  await inMenu.getByRole('button', { name: 'React with tada', exact: true }).click();
  await message('hello there')
    .locator('[data-reaction-key="🎉"][aria-pressed="true"]')
    .waitFor(PATIENCE);
  await reactedWith(hello, '🎉');
  // And they lead the emoji board that adds a reaction.
  await message('still waiting on it').hover();
  await message('still waiting on it').getByRole('button', { name: 'Add reaction' }).click();
  const firstRecent = page.locator('[data-group-id="recent_group"] [data-emoji-data]').first();
  await firstRecent.waitFor(PATIENCE);
  assert.equal(await firstRecent.getAttribute('data-emoji-data'), '🎉');
  await firstRecent.click();
  await message('still waiting on it')
    .locator('[data-reaction-key="🎉"][aria-pressed="true"]')
    .waitFor(PATIENCE);
  // Once the board has opened, the picture no pack refers to is cleared from
  // the device, and the pack's own stays.
  await eventually(async () => {
    const kept = await keptPictures();
    return !kept.includes(forgottenPicture) && kept.includes(packPicture);
  });

  // The emoji written in messages lead the emoji suggestions of the composer.
  await composer.click();
  await page.keyboard.insertText('🚀 liftoff');
  await page.keyboard.press('Enter');
  await message('liftoff').waitFor(PATIENCE);
  await eventually(async () =>
    (await friend.latest(talk)).some((event) => event.content?.body === '🚀 liftoff')
  );
  await composer.click();
  await eventually(async () => {
    await page.keyboard.type(':');
    // The suggestions are buttons that end in a shortcode; the first leads.
    const first = page
      .getByRole('button')
      .filter({ hasText: /:[a-z0-9_+-]+:$/ })
      .first();
    const leads =
      (await first.isVisible()) && (await first.innerText()).trim().endsWith(':rocket:');
    await page.keyboard.press('Backspace');
    return leads;
  });

  // A reaction with a custom emoji shows what the emoji is called, and joining
  // it names the emoji the same way.
  const partyEmoji = await friend.upload(png(32, [250, 200, 0]));
  await friend.sendEvent(talk, 'm.reaction', {
    'm.relates_to': { rel_type: 'm.annotation', event_id: morning, key: partyEmoji },
    shortcode: 'party',
  });
  const party = message('morning').locator(`[data-reaction-key="${partyEmoji}"]`);
  await party.waitFor(PATIENCE);
  await eventually(() =>
    party.evaluate(
      (element) =>
        element.querySelector('img[alt="party"]') !== null ||
        element.textContent.includes(':party:')
    )
  );
  await party.click();
  await message('morning')
    .locator(`[data-reaction-key="${partyEmoji}"][aria-pressed="true"]`)
    .waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk, 40)
    ).some(
      (event) =>
        event.type === 'm.reaction' &&
        event.sender === me.userId &&
        event.content['m.relates_to']?.key === partyEmoji &&
        event.content.shortcode === 'party'
    )
  );

  // Deleting a message removes it for everyone.
  await composer.click();
  await page.keyboard.type('ignore this one');
  await page.keyboard.press('Enter');
  const doomed = message('ignore this one');
  await doomed.waitFor(PATIENCE);
  await eventually(async () =>
    (await friend.latest(talk)).some((event) => event.content?.body === 'ignore this one')
  );
  // The row knows its event once the homeserver's copy came back to it.
  const doomedEventId = await eventually(() => doomed.getAttribute('data-message-id'), PATIENCE);
  await doomed.hover();
  await doomed.getByRole('button', { name: 'Message options' }).click();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.locator('form').getByRole('button', { name: 'Delete', exact: true }).click();
  await doomed.waitFor({ state: 'detached', ...PATIENCE });

  // With hidden events shown, the deleted message stays in the timeline and
  // takes reactions. The setting opens a timeline of its own, whose rows have
  // new item IDs: the row is found by its event.
  const showHidden = (on) =>
    page.evaluate((value) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      localStorage.setItem('settings', JSON.stringify({ ...settings, showHiddenEvents: value }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
    }, on);
  await showHidden(true);
  const deleted = timeline.locator(`[data-message-id="${doomedEventId}"]`);
  await deleted.hover();
  await deleted.getByRole('button', { name: 'React with tada', exact: true }).waitFor(PATIENCE);
  await deleted.getByRole('button', { name: 'Add reaction' }).waitFor(PATIENCE);
  await showHidden(false);
  // This device kept its text, so the row stays, as a deleted message whose
  // text the menu shows again.
  await deleted.filter({ hasText: 'This message has been deleted' }).waitFor(PATIENCE);
  await eventually(async () =>
    (await friend.latest(talk, 20)).every((event) => event.content?.body !== 'ignore this one')
  );

  // Return from another room with each variant selected. Check both the
  // requested timeline and the events received by the other account.
  const openRoom = async (roomId, name) => {
    await page.locator(`[data-room-id="${roomId}"]`).getByText(name, { exact: true }).click();
    await page.getByTestId('room-title').getByText(name, { exact: true }).waitFor(PATIENCE);
  };
  const checkVariantAfterSwitch = async (on) => {
    await showHidden(on);
    await openRoom(archive, 'Archive');
    await message('a look back').waitFor(PATIENCE);
    const archiveEvents = await me.latest(archive);
    await openRoom(talk, 'Talk');

    const text = `written with hidden events ${on ? 'on' : 'off'}`;
    const edited = `edited with hidden events ${on ? 'on' : 'off'}`;
    const eventId = await me.send(talk, text);
    const row = timeline.locator(`[data-message-id="${eventId}"]`);
    await row.getByText(text).waitFor(PATIENCE);
    await page.evaluate(() => {
      Reflect.get(window, 'timelineActions').length = 0;
    });

    await row.hover();
    await row.getByRole('button', { name: 'React with tada', exact: true }).click();
    await row.locator('[data-reaction-key="🎉"][aria-pressed="true"]').waitFor(PATIENCE);
    await reactedWith(eventId, '🎉');
    await row.hover();
    await row.getByRole('button', { name: 'Edit message' }).click();
    await rewrite(text, edited);
    await row.getByText(edited).waitFor(PATIENCE);
    await eventually(async () =>
      (
        await friend.latest(talk)
      ).some(
        (event) =>
          event.content?.['m.relates_to']?.event_id === eventId &&
          event.content?.['m.new_content']?.body === edited
      )
    );
    await row.hover();
    await row.getByRole('button', { name: 'Message options' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.locator('form').getByRole('button', { name: 'Delete', exact: true }).click();
    await eventually(async () => {
      const event = await friend.get(
        `/rooms/${encodeURIComponent(talk)}/event/${encodeURIComponent(eventId)}`
      );
      return !!event.unsigned?.redacted_because;
    });
    assert.deepEqual(
      await page.evaluate(() => Reflect.get(window, 'timelineActions')),
      ['timeline.react', 'timeline.edit', 'timeline.redact'].map((method) => ({
        method,
        roomId: talk,
        focus: { t: 'live' },
        showHidden: on,
      }))
    );
    assert.deepEqual(
      (await me.latest(archive)).map((event) => event.event_id),
      archiveEvents.map((event) => event.event_id)
    );
    console.log(`After switching rooms, react, edit and delete used Show Hidden Events=${on}`);
  };
  await checkVariantAfterSwitch(true);
  await checkVariantAfterSwitch(false);

  // A picture loads without the page ever holding the account's token.
  const picture = await friend.upload(png(64, [200, 80, 40]));
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.image',
    body: 'sunset.png',
    url: picture,
    info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
  });
  const image = timeline.locator('img[alt="sunset.png"]');
  await image.waitFor(PATIENCE);
  await eventually(() => image.evaluate((img) => img.complete && img.naturalWidth > 0));

  // A file is attached and sent with what was typed as its caption: one
  // message, with the picture's details, that shows as soon as it is sent.
  const attach = async (name, color) => {
    const chooser = page.waitForEvent('filechooser');
    await page.getByRole('button', { name: 'Attach' }).click();
    await (await chooser).setFiles({ name, mimeType: 'image/png', buffer: png(48, color) });
    await page.getByText(name).first().waitFor(PATIENCE);
  };
  await attach('chart.png', [20, 160, 90]);
  await composer.click();
  await page.keyboard.type('the numbers');
  await page.keyboard.press('Enter');
  const chart = message('the numbers');
  await chart.waitFor(PATIENCE);
  await eventually(() =>
    chart
      .locator('img')
      .first()
      .evaluate((img) => img.complete && img.naturalWidth > 0)
  );
  await eventually(async () =>
    (
      await friend.latest(talk)
    ).some(
      (event) =>
        event.content?.msgtype === 'm.image' &&
        event.content.body === 'the numbers' &&
        event.content.filename === 'chart.png' &&
        event.content.url?.startsWith('mxc://') &&
        event.content.info?.w === 48
    )
  );

  // A picture opens in one viewer for the whole room: it steps to the room's
  // other pictures, and its strip shows all of them, the open one marked.
  await image.click();
  const closeViewer = page.getByRole('button', { name: 'Close image viewer' }).first();
  await closeViewer.waitFor(PATIENCE);
  const inStrip = (alt) => page.locator(`button[aria-label="${alt}"]`);
  const current = (alt) =>
    eventually(async () => (await inStrip(alt).getAttribute('aria-current')) === 'true', PATIENCE);
  await current('sunset.png');
  await inStrip('the numbers').waitFor();
  const previousImage = page.getByRole('button', { name: 'Previous image' });
  const nextImage = page.getByRole('button', { name: 'Next image' });
  assert.equal(await previousImage.isDisabled(), true);
  await nextImage.click();
  await current('the numbers');
  await eventually(() => previousImage.isEnabled(), PATIENCE);
  assert.equal(await nextImage.isDisabled(), true);
  await previousImage.click();
  await current('sunset.png');
  // A picture of the strip opens when it is chosen.
  await eventually(() => nextImage.isEnabled(), PATIENCE);
  await inStrip('the numbers').click();
  await current('the numbers');
  await closeViewer.click();
  await closeViewer.waitFor({ state: 'detached', ...PATIENCE });
  // At phone width the viewer's buttons stand on the screen, none over
  // another, also at the largest Page Zoom the settings offer a phone user
  // (the zoom controls then take a row of their own).
  const roomSize = page.viewportSize();
  await page.setViewportSize({ width: 360, height: 780 });
  for (const zoom of [100, 150]) {
    // As Settings > Appearance sets it.
    // eslint-disable-next-line no-await-in-loop
    await page.evaluate((percent) => {
      document.documentElement.style.fontSize =
        percent === 100 ? '' : `calc(1em * ${percent / 100})`;
    }, zoom);
    // eslint-disable-next-line no-await-in-loop
    await image.click();
    // eslint-disable-next-line no-await-in-loop
    await page.getByRole('button', { name: 'Zoom In' }).waitFor(PATIENCE);
    assert.deepEqual(
      // eslint-disable-next-line no-await-in-loop
      await closeViewer.evaluate((close) => {
        const header = close.closest('header') ?? close.parentElement.parentElement;
        const boxes = [...header.querySelectorAll('button')]
          .map((button) => [button.getAttribute('aria-label'), button.getBoundingClientRect()])
          .filter(([, box]) => box.width > 0);
        const problems = [];
        boxes.forEach(([name, box], at) => {
          if (box.left < 0 || box.right > window.innerWidth)
            problems.push(`${name} off the screen`);
          boxes.slice(at + 1).forEach(([other, next]) => {
            const across = box.left < next.right - 0.5 && next.left < box.right - 0.5;
            const down = box.top < next.bottom - 0.5 && next.top < box.bottom - 0.5;
            if (across && down) problems.push(`${name} over ${other}`);
          });
        });
        return problems;
      }),
      [],
      `Page Zoom ${zoom}%`
    );
    // eslint-disable-next-line no-await-in-loop
    await closeViewer.click();
    // eslint-disable-next-line no-await-in-loop
    await closeViewer.waitFor({ state: 'detached', ...PATIENCE });
  }
  await page.evaluate(() => {
    document.documentElement.style.fontSize = '';
  });
  await page.setViewportSize(roomSize);

  // Pictures someone sends one after another show side by side in one
  // message, each with its own menu, and open in the same viewer.
  // The timeline shows a picture's thumbnail, the viewer its original.
  const mediaRequests = [];
  page.on('request', (request) => {
    if (request.url().includes('/media/')) mediaRequests.push(request.url());
  });
  const mediaOf = {};
  const requested = (kind, body, query = '') =>
    eventually(
      () =>
        mediaRequests.some(
          (url) => url.includes(`/${kind}/${mediaOf[body]}`) && url.includes(query)
        ),
      PATIENCE
    );
  const sendPicture = async (body, color) => {
    const url = await friend.upload(png(64, color));
    mediaOf[body] = url.slice('mxc://'.length);
    return friend.sendEvent(talk, 'm.room.message', {
      msgtype: 'm.image',
      body,
      url,
      info: { w: 64, h: 64, mimetype: 'image/png', size: 200 },
    });
  };
  // Keep the read marker from moving between the pictures while they arrive.
  await openRoom(archive, 'Archive');
  await message('a look back').waitFor(PATIENCE);
  const firstPicture = await sendPicture('dock.png', [40, 40, 200]);
  const secondPicture = await sendPicture('pier.png', [200, 200, 40]);
  await openRoom(talk, 'Talk');
  const group = timeline.getByTestId('image-group');
  await group.locator('img[alt="pier.png"]').waitFor(PATIENCE);
  await group.locator('img[alt="dock.png"]').waitFor();
  assert.equal(await group.count(), 1);
  assert.equal(await group.locator('[data-image-tile]').count(), 2);
  // The second picture has no message of its own.
  assert.equal(
    await timeline
      .locator(`[data-message-id="${firstPicture}"]`)
      .locator('[data-image-tile]')
      .count(),
    2
  );
  const secondTile = group.locator(`[data-message-id="${secondPicture}"][data-image-tile]`);
  assert.equal(await secondTile.count(), 1);
  await secondTile.getByRole('button', { name: 'Image options' }).click();
  const imageMenuLink = page.getByRole('button', { name: 'Copy Link', exact: true });
  await imageMenuLink.waitFor(PATIENCE);
  await inMenu.getByRole('button', { name: 'React with tada', exact: true }).click(PATIENCE);
  await imageMenuLink.waitFor({ state: 'hidden', ...PATIENCE });
  await reactedWith(secondPicture, '🎉');
  await secondTile.getByRole('button', { name: 'Image options' }).click();
  await page.getByText('Add Reaction', { exact: true }).click();
  await page.getByPlaceholder('Search or type a reaction').fill('thumbsup');
  await page
    .locator(
      '[data-group-id="search_group"] [data-emoji-data="👍"][data-emoji-shortcode="thumbsup"]'
    )
    .click(PATIENCE);
  await reactedWith(secondPicture, '👍', 'thumbsup');
  await requested('thumbnail', 'pier.png', 'width=300&height=400');
  await secondTile.locator('img[alt="pier.png"]').click();
  await closeViewer.waitFor(PATIENCE);
  await current('pier.png');
  await inStrip('dock.png').waitFor();
  await requested('download', 'pier.png');
  await closeViewer.click();
  await closeViewer.waitFor({ state: 'detached', ...PATIENCE });

  // The settings for pictures: wrapped rows, no grouping, and originals in
  // the timeline instead of thumbnails.
  const inARow = async (name) => {
    await openSettings(page, 'Media', PATIENCE);
    await settingRow(page, 'grouped').getByRole('radio', { name, exact: true }).click(PATIENCE);
    await closeSettings(page, PATIENCE);
    await timeline.waitFor(PATIENCE);
  };
  /** Whether what holds all pictures of the group lets them go on in the next line. */
  const goesOn = () =>
    group.evaluate((one) => {
      const tiles = [...one.querySelectorAll('[data-image-tile]')];
      if (tiles.length < 2) return false;
      let holder = tiles[0].parentElement;
      while (!holder.contains(tiles.at(-1))) holder = holder.parentElement;
      return getComputedStyle(holder).flexWrap === 'wrap';
    });
  /** On how many lines the pictures stand: one no further right begins the next. */
  const lines = () =>
    group.locator('[data-image-tile]').evaluateAll((all) => {
      const lefts = all.map((one) => one.getBoundingClientRect().left);
      return lefts.filter((left, index) => index === 0 || left <= lefts[index - 1]).length;
    });
  /** Leaves room for one picture and a half, or for all there is. */
  const narrow = (on) =>
    group.evaluate((one, isOn) => {
      const { width } = one.querySelector('[data-image-tile]').getBoundingClientRect();
      one.style.setProperty('max-width', isOn ? `${Math.round(width * 1.5)}px` : null);
    }, on);
  assert.equal(await goesOn(), false, 'one line');
  await narrow(true);
  assert.equal(await lines(), 1, 'one line that scrolls');
  await narrow(false);
  await inARow('Several lines');
  await eventually(goesOn, PATIENCE);
  await narrow(true);
  await eventually(async () => (await lines()) > 1, PATIENCE);
  await narrow(false);
  await inARow('Separately');
  assert.equal(await flipSetting(page, 'Media', 'thumbnails', PATIENCE), 'false');
  await group.waitFor({ state: 'detached', ...PATIENCE });
  await timeline
    .locator(`[data-message-id="${secondPicture}"]`)
    .locator('img[alt="pier.png"]')
    .waitFor(PATIENCE);
  await sendPicture('buoy.png', [200, 40, 40]);
  await timeline.locator('img[alt="buoy.png"]').waitFor(PATIENCE);
  await requested('download', 'buoy.png');
  assert.equal(
    mediaRequests.some((url) => url.includes(`/thumbnail/${mediaOf['buoy.png']}`)),
    false
  );
  assert.equal(await timeline.getByTestId('image-group').count(), 0);
  await inARow('One line');
  assert.equal(await flipSetting(page, 'Media', 'thumbnails', PATIENCE), 'true');
  await group.waitFor(PATIENCE);

  // Someone typing is announced, and the announcement goes away.
  await friend.setTyping(talk, true);
  await page.getByText('is typing...').waitFor(PATIENCE);
  await friend.setTyping(talk, false);
  await page.getByText('is typing...').waitFor({ state: 'detached', ...PATIENCE });

  // A thread is started from a message, as in v1.9.3: "Reply in thread"
  // picks the message as the one answered, in its thread, and the thread
  // opens once the answer is sent. It takes the place of the room's
  // timeline, with the message it starts at on top.
  const starter = timeline.locator(`[data-message-id="${question}"]`);
  await starter.hover();
  await starter.getByRole('button', { name: 'Reply in thread' }).click();
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor(PATIENCE);
  const threadHeader = page.getByTestId('thread-header');
  assert.equal(await threadHeader.count(), 0, 'the thread opened before anything was sent');
  const threadRow = page.locator(`[data-thread-id="${question}"]`);
  await composer.click();
  await page.keyboard.type('only the tests are left');
  await page.keyboard.press('Enter');
  await threadHeader.waitFor(PATIENCE);
  await page.waitForURL(/thread=/);
  await timeline.locator(`[data-message-id="${question}"]`).waitFor(PATIENCE);
  // What was written went into the thread, for the homeserver too.
  await message('only the tests are left').waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).some(
      (event) =>
        event.content?.body === 'only the tests are left' &&
        event.content['m.relates_to']?.rel_type === 'm.thread' &&
        event.content['m.relates_to'].event_id === question
    )
  );
  // Someone else's reply arrives in the open thread.
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.text',
    body: 'then ship it',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: question,
      is_falling_back: true,
      'm.in_reply_to': { event_id: question },
    },
  });
  await message('then ship it').waitFor(PATIENCE);
  // A reply that comes while the thread is open is read there and then.
  await threadRow.getByText('then ship it').waitFor(PATIENCE);
  await threadRow
    .locator('[data-testid="unread-badge"]')
    .waitFor({ state: 'detached', ...PATIENCE });
  // Back in the room the replies are kept out of the timeline, and the
  // message says that a thread hangs off it.
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  const threadChip = timeline.locator(`[data-thread-root="${question}"]`);
  await threadChip.getByText('2 replies').waitFor(PATIENCE);
  assert.equal(await message('only the tests are left').count(), 0);
  await page.evaluate(() => {
    window.copies = [];
  });
  await starter.hover();
  await starter.getByRole('button', { name: 'Message options' }).click();
  await page.getByRole('button', { name: 'Copy Link', exact: true }).click();
  const threadLink = await eventually(() => page.evaluate(() => window.copies[0]?.text));
  assert.ok(threadLink.startsWith(`https://matrix.to/#/${talk}/${question}?`));
  assert.equal(new URLSearchParams(threadLink.split('?')[1]).get('thread'), question);
  assert.equal(await page.evaluate(() => window.copies[0].inClick), true);
  // The summary opens the thread again.
  await threadChip.click();
  await message('only the tests are left').waitFor(PATIENCE);
  await message('then ship it').waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  // A thread's row names the message it starts at, and opens the thread.
  await threadRow.getByText('did the build finish?').waitFor(PATIENCE);
  await threadRow.getByText('then ship it').waitFor(PATIENCE);
  await threadRow.click();
  await threadHeader.waitFor(PATIENCE);
  await page.locator(`[data-thread-id="${question}"][aria-selected="true"]`).waitFor(PATIENCE);
  await message('only the tests are left').waitFor(PATIENCE);
  // Staying in the thread reads what was left unread there (whether a badge
  // showed depends on how long the steps before stayed in the thread), so
  // the count below starts from nothing.
  await threadRow
    .locator('[data-testid="unread-badge"]')
    .waitFor({ state: 'detached', ...PATIENCE });
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  // A reply that comes in while the thread is closed is counted on its row,
  // and reading the thread clears the count.
  await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.text',
    body: 'one more thing',
    'm.relates_to': {
      rel_type: 'm.thread',
      event_id: question,
      is_falling_back: true,
      'm.in_reply_to': { event_id: question },
    },
  });
  await threadRow.getByText('one more thing').waitFor(PATIENCE);
  const threadBadge = threadRow.locator('[data-testid="unread-badge"]');
  await threadBadge.waitFor(PATIENCE);
  // The row shows the reply as the room's row shows the room, where it is
  // the one unread message: the same number, or the same dot.
  // (A room's row marks itself unread and shows a badge only for a count.)
  const roomRow = page.locator(`[data-room-id="${talk}"]`).first();
  const roomBadge = roomRow.locator('[data-testid="unread-badge"]');
  await eventually(
    async () =>
      (await roomRow.getAttribute('data-highlight')) === 'true' &&
      ((await roomBadge.count()) === 1 ? await roomBadge.getAttribute('data-count') : '0') ===
        (await threadBadge.getAttribute('data-count'))
  );
  await threadRow.click();
  await message('one more thing').waitFor(PATIENCE);
  await threadRow
    .locator('[data-testid="unread-badge"]')
    .waitFor({ state: 'detached', ...PATIENCE });

  // What is written in a thread stays with the thread, and what is written in
  // the room with the room: leaving one for the other never sends a draft (its
  // text, its quote or its files) to the wrong place.
  await composer.click();
  await page.keyboard.type('for the thread only');
  await message('one more thing').hover();
  await message('one more thing').getByRole('button', { name: 'Reply', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  await attach('plan.png', [90, 60, 200]);
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => !(await composer.innerText()).includes('for the thread only'));
  assert.equal(await page.getByRole('button', { name: 'Cancel reply' }).count(), 0);
  assert.equal(await page.getByText('plan.png').count(), 0);
  await composer.click();
  await page.keyboard.type('for the room only');
  await threadRow.click();
  await threadHeader.waitFor(PATIENCE);
  await eventually(async () => (await composer.innerText()).includes('for the thread only'));
  assert.ok(!(await composer.innerText()).includes('for the room only'));
  await page.getByRole('button', { name: 'Cancel reply' }).waitFor();
  await page.getByText('plan.png').first().waitFor(PATIENCE);
  await composer.click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');
  await message('for the thread only').waitFor(PATIENCE);
  /** @type {{ event_id: string } | undefined} */
  let threadOnly;
  await eventually(async () => {
    threadOnly = (await friend.latest(talk, 20)).find(
      (event) =>
        event.content?.body === 'for the thread only' &&
        event.content.filename === 'plan.png' &&
        event.content['m.relates_to']?.rel_type === 'm.thread' &&
        event.content['m.relates_to'].event_id === question
    );
    return !!threadOnly;
  });
  assert.ok(threadOnly);
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  await eventually(async () => (await composer.innerText()).includes('for the room only'));
  // Only the thread's summary on its first message names it in the room.
  assert.equal(await timeline.locator(`[data-message-id="${threadOnly.event_id}"]`).count(), 0);
  // The room's draft is not needed further on.
  await composer.click();
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Backspace');
  await eventually(async () => !(await composer.innerText()).includes('for the room only'));

  // An animated picture staged in a thread is still made ready there while
  // the user is in the room.
  await threadRow.click();
  await threadHeader.waitFor(PATIENCE);
  const loop = await readFile(
    new URL('./fixtures/pack-media/huge-animation.webp', import.meta.url)
  );
  const loopChooser = page.waitForEvent('filechooser');
  await page.getByRole('button', { name: 'Attach' }).click();
  await page.evaluate(() => {
    window.holdThumbnail = true;
  });
  await (await loopChooser).setFiles({ name: 'loop.webp', mimeType: 'image/webp', buffer: loop });
  const preparing = page.getByText('Preparing animated thumbnail...');
  await preparing.waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });
  assert.equal(await page.getByText('loop.webp').count(), 0);
  await eventually(async () => page.evaluate(() => !!window.releaseThumbnail), PATIENCE);
  await page.evaluate(() => window.releaseThumbnail?.());
  await threadRow.click();
  await threadHeader.waitFor(PATIENCE);
  await page.getByText('loop.webp').first().waitFor(PATIENCE);
  await preparing.waitFor({ state: 'detached', timeout: 60_000 });
  await page.getByRole('button', { name: 'Cancel Upload' }).click();
  await page.getByText('loop.webp').waitFor({ state: 'detached', ...PATIENCE });
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadHeader.waitFor({ state: 'detached', ...PATIENCE });

  // A poll is made from the composer.
  await composer.click();
  await page.keyboard.type('/poll');
  await page.locator('button').getByText('/poll', { exact: true }).click(PATIENCE);
  await page.keyboard.press('Enter');
  await page.getByPlaceholder('Ask a question…').fill('Where?');
  await page.getByPlaceholder('Option 1').fill('North');
  await page.getByPlaceholder('Option 2').fill('Wset');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const poll = timeline.getByTestId('poll').last();
  await poll.getByText('Where?').waitFor(PATIENCE);
  const POLL = 'org.matrix.msc3381.poll';
  const pollStart = await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).find((event) => event.type === `${POLL}.start` && !event.content['m.relates_to'])
  );
  // Whoever made it may change it while nobody has voted: the dialog opens
  // with the poll as it is, and the change goes out as an edit.
  await poll.getByText('Edit', { exact: true }).click();
  await page.getByText('Edit poll').first().waitFor(PATIENCE);
  assert.equal(await page.getByPlaceholder('Ask a question…').inputValue(), 'Where?');
  assert.equal(await page.getByPlaceholder('Option 2').inputValue(), 'Wset');
  await page.getByPlaceholder('Ask a question…').fill('Where to?');
  await page.getByPlaceholder('Option 2').fill('South');
  await page.getByRole('button', { name: 'Save', exact: true }).click();
  await poll.getByText('Where to?').waitFor(PATIENCE);
  await poll.getByText('South', { exact: true }).waitFor(PATIENCE);
  const pollEdit = await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).find(
      (event) =>
        event.type === `${POLL}.start` &&
        event.content['m.relates_to']?.rel_type === 'm.replace' &&
        event.content['m.relates_to']?.event_id === pollStart.event_id
    )
  );
  assert.equal(
    pollEdit.content['m.new_content'][`${POLL}.start`].question['org.matrix.msc1767.text'],
    'Where to?'
  );
  // Someone else's vote is counted.
  const [north, south] = pollEdit.content['m.new_content'][`${POLL}.start`].answers.map(
    (answer) => answer.id
  );
  const reference = { rel_type: 'm.reference', event_id: pollStart.event_id };
  const pollEnd = {
    'm.relates_to': reference,
    [`${POLL}.end`]: {},
    'org.matrix.msc1767.text': 'Where to? (poll ended)',
    body: 'Where to? (poll ended)',
  };
  // Only whoever made the poll, or may remove it, can end it: an end from
  // anyone else closes nothing and shows nothing.
  await friend.sendEvent(talk, `${POLL}.end`, pollEnd);
  await friend.sendEvent(talk, `${POLL}.response`, {
    'm.relates_to': reference,
    [`${POLL}.response`]: { answers: [south] },
  });
  await poll.getByText('1 vote', { exact: true }).waitFor(PATIENCE);
  assert.equal(await timeline.getByTestId('poll-results').count(), 0);
  // With a vote in, it can no longer be changed.
  assert.equal(await poll.getByText('Edit', { exact: true }).count(), 0);
  assert.equal(await poll.getByText('Poll ended').count(), 0);
  // The account's own vote is marked, counted, and sent.
  await poll.getByRole('radio', { name: 'North' }).click();
  await poll.getByRole('radio', { name: /North/, checked: true }).waitFor(PATIENCE);
  await poll.getByText('2 votes', { exact: true }).waitFor(PATIENCE);
  await eventually(async () =>
    (
      await friend.latest(talk, 20)
    ).some(
      (event) =>
        event.type === `${POLL}.response` &&
        event.sender === me.userId &&
        event.content[`${POLL}.response`]?.answers?.[0] === north
    )
  );
  // Whoever made the poll closes it, after being asked.
  await poll.getByText('End poll', { exact: true }).click();
  await page.getByRole('button', { name: 'End poll', exact: true }).last().click();
  await poll.getByText('Poll ended').waitFor(PATIENCE);
  // Where it was ended, its final results show, once.
  const results = timeline.getByTestId('poll-results');
  await results.getByText('Final results').waitFor(PATIENCE);
  await results.getByText('Where to?').waitFor(PATIENCE);
  await results.getByText(/· 2 votes$/).waitFor(PATIENCE);
  assert.equal(await results.count(), 1);
  assert.equal(await results.getByRole('radio').count(), 0);
  // Only whoever made a poll may change it, also while nobody has voted.
  await friend.sendEvent(talk, `${POLL}.start`, {
    [`${POLL}.start`]: {
      question: { 'org.matrix.msc1767.text': 'Lunch?' },
      kind: `${POLL}.disclosed`,
      max_selections: 1,
      answers: [
        { id: 'soup', 'org.matrix.msc1767.text': 'Soup' },
        { id: 'salad', 'org.matrix.msc1767.text': 'Salad' },
      ],
    },
    'org.matrix.msc1767.text': 'Lunch?',
  });
  const theirPoll = timeline.getByTestId('poll').filter({ hasText: 'Lunch?' });
  await theirPoll.getByText('0 votes', { exact: true }).waitFor(PATIENCE);
  assert.equal(await theirPoll.getByText('Edit', { exact: true }).count(), 0);

  // A link to a message from long ago opens the room on that message. How
  // much of what lies between it and today gets loaded is the homeserver's
  // doing: some hand out more than a page when asked for one.
  const onScreen = (text) =>
    eventually(
      () =>
        timeline.evaluate((scroll, wanted) => {
          const view = scroll.getBoundingClientRect();
          return Array.from(scroll.querySelectorAll('[data-item-id]')).some((row) => {
            const box = row.getBoundingClientRect();
            return (
              row.innerText.split('\n').includes(wanted) &&
              box.bottom > view.top &&
              box.top < view.bottom
            );
          });
        }, text),
      PATIENCE
    );
  const linkTo = (eventId) =>
    `${base}/#/home/${encodeURIComponent(archive)}/${encodeURIComponent(eventId)}/`;
  await page.goto(linkTo(entryIds[9]));
  await onScreen('entry 10');

  // From there the way back to today is one click, and the address no longer
  // names the old message.
  await page.getByText('Jump to Latest').click();
  await message('a look back').waitFor(PATIENCE);
  await onScreen(`entry ${HISTORY}`);
  await eventually(() => !page.url().includes(encodeURIComponent(entryIds[9])));

  // The message that an answer quotes is one click away as well, however
  // long ago it was written.
  // What starts to blink, and when, kept for a failure below: the row, its
  // node (the same one or a new one) and the address then.
  await page.evaluate(() => {
    const nodes = new WeakMap();
    let next = 0;
    const started = performance.now();
    const blinking = new Set();
    /** @type {{ ms: number, row: string | null, node: number, url: string }[]} */
    const blinks = [];
    /** @type {any} */ (window).diracBlinks = blinks;
    const look = () => {
      document.querySelectorAll('[data-item-id]').forEach((row) => {
        const on = [row, ...row.querySelectorAll('*')].some((element) =>
          getComputedStyle(element).animationName.includes('highlight')
        );
        if (on && !blinking.has(row)) {
          if (!nodes.has(row)) nodes.set(row, (next += 1));
          blinks.push({
            ms: Math.round(performance.now() - started),
            row: row.getAttribute('data-item-id'),
            node: nodes.get(row),
            url: window.location.hash,
          });
        }
        if (on) blinking.add(row);
        else blinking.delete(row);
      });
    };
    let queued = false;
    const soon = () => {
      if (queued) return;
      queued = true;
      requestAnimationFrame(() => {
        queued = false;
        look();
      });
    };
    new MutationObserver(soon).observe(document.body, {
      subtree: true,
      childList: true,
      attributes: true,
      attributeFilter: ['class'],
    });
  });
  await message('a look back').locator(`[data-event-id="${entryIds[2]}"]`).click();
  await onScreen('entry 3');
  // It blinks once to say which it is, for two seconds as in v1.9.3, and
  // stays still after that: also when the window changes size or something
  // new arrives.
  const highlightedRow = (text) =>
    message(text)
      .first()
      .evaluate((row) =>
        [row, ...row.querySelectorAll('*')].some((element) =>
          getComputedStyle(element).animationName.includes('highlight')
        )
      );
  const highlighted = () => highlightedRow('entry 3');
  const jumped = Date.now();
  assert.equal(await highlighted(), true, 'the message jumped to is not highlighted');
  await eventually(async () => !(await highlighted()), { timeout: 4_000 }).catch(() => {
    throw new Error(`still highlighted ${Date.now() - jumped} ms after the jump`);
  });
  const stillAfter = async (what, checks = 10) => {
    for (let check = 0; check < checks; check += 1) {
      // eslint-disable-next-line no-await-in-loop
      await page.waitForTimeout(150);
      // eslint-disable-next-line no-await-in-loop
      const again = await highlighted();
      if (again) {
        // eslint-disable-next-line no-await-in-loop
        const blinks = await page.evaluate(() => /** @type {any} */ (window).diracBlinks);
        assert.fail(`highlighted again after ${what}; blinks: ${JSON.stringify(blinks)}`);
      }
    }
  };
  const windowSize = page.viewportSize();
  await page.setViewportSize({ width: windowSize.width - 120, height: windowSize.height - 80 });
  await stillAfter('a resize');
  await page.setViewportSize(windowSize);
  await stillAfter('a resize back');
  // Far from the newest messages, the new one is not drawn: the view only
  // takes it in.
  await me.send(archive, 'meanwhile, on another device');
  await stillAfter('a new message', 20);
  // A link to a message, followed from another room, ends its highlight the
  // same way.
  const sixth = `https://matrix.to/#/${archive}/${entryIds[5]}?via=${me.server}`;
  await me.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.text',
    body: `the sixth entry: ${sixth}`,
    format: 'org.matrix.custom.html',
    formatted_body: `the sixth entry: <a href="${sixth}">${sixth}</a>`,
  });
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await message('the sixth entry')
    .locator(`[data-mention-event-id="${entryIds[5]}"]`)
    .click(PATIENCE);
  await onScreen('entry 6');
  await eventually(() => highlightedRow('entry 6'), { timeout: 10_000 }).catch(() => {
    throw new Error('the message a link went to is not highlighted');
  });
  const linkedAt = Date.now();
  await eventually(async () => !(await highlightedRow('entry 6')), { timeout: 4_000 }).catch(() => {
    throw new Error(`a linked message still highlighted ${Date.now() - linkedAt} ms on`);
  });
  // Writing something returns to today, where it shows.
  await composer.click();
  await page.keyboard.type('back in the present');
  await page.keyboard.press('Enter');
  await message('back in the present').waitFor(PATIENCE);
  await onScreen(`entry ${HISTORY}`);

  // A message is pinned from its menu, and the header counts it.
  const newest = message(`entry ${HISTORY}`).first();
  await newest.hover();
  await newest.getByRole('button', { name: 'Message options' }).click();
  await page.getByRole('button', { name: 'Pin Message', exact: true }).click();
  const pinButton = page.getByRole('button', { name: 'Pinned messages' });
  await eventually(async () => (await pinButton.innerText()).includes('1'), PATIENCE);
  // Another device pins one from long ago. The list has both with what they
  // say, and its arrow shows the old one where it stands in the room.
  await me.setState(archive, 'm.room.pinned_events', '', {
    pinned: [entryIds[HISTORY - 1], entryIds[19]],
  });
  await eventually(async () => (await pinButton.innerText()).includes('2'), PATIENCE);
  await pinButton.click();
  const pins = page.getByRole('complementary', { name: 'Pinned Messages' });
  await pins.getByText(`entry ${HISTORY}`, { exact: true }).waitFor(PATIENCE);
  const oldPin = pins.locator(`[data-beside-row="${entryIds[19]}"]`);
  await oldPin.getByText('entry 20', { exact: true }).waitFor(PATIENCE);
  await oldPin.getByRole('button', { name: /^Go to the message/ }).click();
  await onScreen('entry 20');
  // From the list, which stays, it is unpinned again.
  await pins
    .locator(`[data-beside-row="${entryIds[19]}"]`)
    .getByRole('button', { name: 'Unpin' })
    .click();
  await eventually(async () => {
    const { pinned } = await me.get(
      `/rooms/${encodeURIComponent(archive)}/state/m.room.pinned_events/`
    );
    return pinned.length === 1 && pinned[0] === entryIds[HISTORY - 1];
  }, PATIENCE);
  await page.keyboard.press('Escape');
  await pins.waitFor({ state: 'detached', ...PATIENCE });
  // With every entry pinned, more than the newest 128 the timeline loads at
  // once, the oldest pin still shows what it says.
  await me.setState(archive, 'm.room.pinned_events', '', { pinned: entryIds });
  await eventually(async () => (await pinButton.innerText()).includes(`${HISTORY}`), PATIENCE);
  await pinButton.click();
  await pins.getByText(`entry ${HISTORY}`, { exact: true }).waitFor(PATIENCE);
  const firstPin = pins.locator(`[data-beside-row="${entryIds[0]}"]`);
  await eventually(
    async () => {
      await pins.evaluate((menu) => {
        menu.querySelectorAll('*').forEach((element) => {
          // eslint-disable-next-line no-param-reassign
          if (element.scrollHeight > element.clientHeight + 1) element.scrollTop = 1e9;
        });
      });
      return (await firstPin.getByText('entry 1', { exact: true }).count()) > 0;
    },
    { timeout: 60_000, every: 400 }
  );
  assert.equal(await pins.getByText('This message could not be loaded.').count(), 0);
  // Two unpinned one right after the other are both gone, whatever sync has
  // brought back in between.
  await pins.evaluate((menu) => {
    menu.querySelectorAll('*').forEach((element) => {
      // eslint-disable-next-line no-param-reassign
      if (element.scrollHeight > element.clientHeight + 1) element.scrollTop = 0;
    });
  });
  const unpinOf = (index) =>
    pins.locator(`[data-beside-row="${entryIds[index]}"]`).getByRole('button', { name: 'Unpin' });
  await unpinOf(HISTORY - 1).waitFor(PATIENCE);
  await unpinOf(HISTORY - 1).click();
  await unpinOf(HISTORY - 1).waitFor({ state: 'detached', ...PATIENCE });
  // The list has just moved: nobody answers to that at once.
  await apart(page);
  await unpinOf(HISTORY - 2).click();
  /** @type {string[] | undefined} */
  let lastPins;
  await eventually(async () => {
    const { pinned } = await me.get(
      `/rooms/${encodeURIComponent(archive)}/state/m.room.pinned_events/`
    );
    lastPins = pinned;
    return (
      pinned.length === HISTORY - 2 &&
      !pinned.includes(entryIds[HISTORY - 1]) &&
      !pinned.includes(entryIds[HISTORY - 2])
    );
  }, PATIENCE).catch(async (error) => {
    console.log(
      'PINS',
      JSON.stringify({
        count: lastPins?.length,
        newest: lastPins?.includes(entryIds[HISTORY - 1]),
        second: lastPins?.includes(entryIds[HISTORY - 2]),
        failed: await pins.getByText('was not unpinned').count(),
      })
    );
    throw error;
  });
  // Someone pins the newest again once the list shows it gone; unpinning
  // another then leaves it pinned.
  await eventually(async () => (await pinButton.innerText()).includes(`${HISTORY - 2}`), PATIENCE);
  await unpinOf(HISTORY - 1).waitFor({ state: 'detached', ...PATIENCE });
  // They are gone at once; sync brings it so a moment later.
  await page.waitForTimeout(2_000);
  await me.setState(archive, 'm.room.pinned_events', '', {
    pinned: [...(lastPins ?? []), entryIds[HISTORY - 1]],
  });
  await unpinOf(HISTORY - 1).waitFor(PATIENCE);
  await apart(page);
  await unpinOf(HISTORY - 3).click();
  await eventually(async () => {
    const { pinned } = await me.get(
      `/rooms/${encodeURIComponent(archive)}/state/m.room.pinned_events/`
    );
    lastPins = pinned;
    return pinned.length === HISTORY - 2 && !pinned.includes(entryIds[HISTORY - 3]);
  }, PATIENCE);
  assert.ok(lastPins?.includes(entryIds[HISTORY - 1]), 'the pin added back stays');
  await page.keyboard.press('Escape');
  await me.setState(archive, 'm.room.pinned_events', '', { pinned: [entryIds[HISTORY - 1]] });

  // A room's notifications are set from its menu.
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Notifications', exact: true }).click();
  await page.getByRole('menuitemcheckbox', { name: 'Mute this room' }).click();
  await eventually(() =>
    page.evaluate(
      (roomId) => Object.values(window.localStorage).some((value) => value.includes(roomId)),
      archive
    )
  );
  await page.keyboard.press('Escape');
  await page.keyboard.press('Escape');

  // Jumping to the time the room began opens it at its first messages.
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Jump to Time', exact: true }).click();
  await page.getByRole('button', { name: 'Beginning', exact: true }).click();
  await page.getByRole('button', { name: 'Open Timeline', exact: true }).click();
  await eventually(
    () =>
      /#\/home\/[^/]+\/[^/]+\/?$/.test(page.url()) &&
      !page.url().includes(encodeURIComponent(entryIds[19])),
    PATIENCE
  );
  await onScreen('entry 1');

  // A time picked to the minute opens on the first message of that minute,
  // among messages from before and after it, and the room scrolls both ways
  // from there.
  const minutes = await me.createRoom({ name: 'Minutes', preset: 'public_chat' });
  const sentAt = async (eventId) =>
    (await me.get(`/rooms/${encodeURIComponent(minutes)}/event/${encodeURIComponent(eventId)}`))
      .origin_server_ts;
  for (let index = 1; index <= 30; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(minutes, `before ${index}`);
  }
  const lastEarlier = await sentAt(await me.send(minutes, 'last message before the minute'));
  const boundary = (Math.floor(lastEarlier / 60_000) + 1) * 60_000;
  // Start the pair after the homeserver's previous minute, so a kept message
  // from a pair straddling the boundary cannot become the first match.
  await eventually(() => Date.now() >= boundary, { timeout: 65_000 });
  const goneId = await me.send(minutes, 'first message, later deleted');
  const tickId = await me.send(minutes, 'first visible message');
  const tickTs = await sentAt(tickId);
  const goneTs = await sentAt(goneId);
  assert.ok(goneTs >= boundary);
  assert.equal(Math.floor(goneTs / 60_000), Math.floor(tickTs / 60_000));
  await me.put(
    `/rooms/${encodeURIComponent(minutes)}/redact/${encodeURIComponent(goneId)}/test-gone`,
    {}
  );
  for (let index = 1; index <= 30; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    await me.send(minutes, `after ${index}`);
  }
  await page.locator(`[data-room-id="${minutes}"]`).getByText('Minutes', { exact: true }).click();
  await message('after 30').first().waitFor(PATIENCE);
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByRole('button', { name: 'Jump to Time', exact: true }).click();
  const { hour, minute } = await page.evaluate((at) => {
    const when = new Date(at);
    return { hour: when.getHours(), minute: when.getMinutes() };
  }, tickTs);
  const two = (n) => String(n).padStart(2, '0');
  const jumpDialog = page
    .getByRole('button', { name: 'Open Timeline', exact: true })
    .locator('xpath=ancestor::*[.//*[text()="Jump to Time"]][1]');
  // Its date is in the format chosen in Settings > Appearance, as every date
  // in the app (by default D MMM YYYY), not one fixed in the dialog.
  const todayInFormat = await page.evaluate(() =>
    new Date().toLocaleDateString('en-US', { day: 'numeric', month: 'short', year: 'numeric' })
  );
  const [monthShort, dayNumber, yearNumber] = todayInFormat.replace(',', '').split(' ');
  await jumpDialog
    .getByRole('button', { name: `Date ${dayNumber} ${monthShort} ${yearNumber}`, exact: true })
    .waitFor(PATIENCE);
  await jumpDialog.getByRole('button', { name: /^Time \d{1,2}:\d{2}( [AP]M)?$/ }).click();
  const picker = page
    .getByText('Minutes', { exact: true })
    .locator('xpath=ancestor::*[.//*[text()="Hour"]][1]');
  const twelveHour = (await picker.getByRole('button', { name: 'PM', exact: true }).count()) > 0;
  if (twelveHour) {
    await picker.getByRole('button', { name: hour >= 12 ? 'PM' : 'AM', exact: true }).click();
  }
  const hourLabel = twelveHour ? two(hour % 12 === 0 ? 12 : hour % 12) : two(hour);
  await picker.getByRole('button', { name: hourLabel, exact: true }).first().click();
  await picker
    .getByRole('button', { name: two(minute), exact: true })
    .last()
    .click();
  await page.keyboard.press('Escape');
  await page.getByRole('button', { name: 'Open Timeline', exact: true }).click();
  // The timeline opens on that message itself, not one near it.
  await eventually(() => page.url().includes(encodeURIComponent(tickId)), PATIENCE);
  await onScreen('first visible message');
  // What came before is above it, back to the room's first messages, and
  // what came after below it, to the newest.
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      return (await timeline.getByText('before 1', { exact: true }).count()) > 0;
    },
    { timeout: 60_000, every: 400 }
  );
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = scroll.scrollHeight;
      });
      return (await timeline.getByText('after 30', { exact: true }).count()) > 0;
    },
    { timeout: 60_000, every: 400 }
  );

  // A quote of an older reply of a long thread reaches it, though the thread
  // opens at its newest replies; so does a link to one. The way back from a
  // thread is the room at the message it starts at, in place of the thread
  // in the history.
  const inView = (eventId) =>
    eventually(
      () =>
        timeline.evaluate((scroll, wanted) => {
          const view = scroll.getBoundingClientRect();
          const row = scroll.querySelector(`[data-message-id="${CSS.escape(wanted)}"]`);
          if (!row) return false;
          const box = row.getBoundingClientRect();
          return box.bottom > view.top && box.top < view.bottom;
        }, eventId),
      PATIENCE
    );
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${debate}"]`).getByText('Debate', { exact: true }).click();
  const motionChip = timeline.locator(`[data-thread-root="${motion}"]`);
  await motionChip.waitFor(PATIENCE);
  await motionChip.click();
  const threadView = page.getByTestId('thread-header');
  await threadView.waitFor(PATIENCE);
  const recall = message('back to the first point');
  await recall.waitFor(PATIENCE);
  assert.equal(await timeline.locator(`[data-message-id="${points[1]}"]`).count(), 0);
  const olderReplyPath = `#/home/${encodeURIComponent(debate)}/${encodeURIComponent(
    points[1]
  )}/?thread=${encodeURIComponent(motion)}`;
  await page.evaluate((path) => window.location.replace(path), olderReplyPath);
  await inView(points[1]);
  await page.getByRole('button', { name: 'Jump to Latest', exact: true }).click();
  await page.waitForURL(
    (url) => url.href.includes('thread=') && !url.href.includes(encodeURIComponent(points[1]))
  );
  await recall.locator(`[data-event-id="${points[0]}"]`).first().click();
  await inView(points[0]);
  const names = (url, eventId) =>
    url.includes(eventId) || url.includes(encodeURIComponent(eventId));
  await page.getByRole('button', { name: 'Back to the room' }).click();
  await threadView.waitFor({ state: 'detached', ...PATIENCE });
  await page.waitForURL((url) => !url.href.includes('thread=') && names(url.href, motion));
  await inView(motion);
  await page.goBack();
  await page.waitForURL((url) => !url.href.includes('thread=') && !names(url.href, motion));
  // A quote of a message the thread does not hold looks through the whole
  // thread, then shows the message in the room.
  await motionChip.click();
  await threadView.waitFor(PATIENCE);
  await message('as the aside said').locator(`[data-event-id="${aside}"]`).first().click();
  await threadView.waitFor({ state: 'detached', timeout: 60_000 });
  await page.waitForURL((url) => !url.href.includes('thread=') && names(url.href, aside));
  await inView(aside);

  // A long room opens at its newest message and pages back to its first.
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${archive}"]`).getByText('Archive', { exact: true }).click();
  await message(`entry ${HISTORY}`).first().waitFor(PATIENCE);
  assert.equal(
    await message('entry 1')
      .filter({ hasText: /entry 1$/ })
      .count(),
    0
  );
  await eventually(
    async () => {
      await timeline.evaluate((scroll) => {
        // eslint-disable-next-line no-param-reassign
        scroll.scrollTop = 0;
      });
      // Scrolling to the top loads more, until the room's first message and
      // the note that the conversation begins there are both shown.
      return (
        (await timeline.getByText('entry 1', { exact: true }).count()) > 0 &&
        (await timeline.getByText('This is the start of the conversation.').count()) > 0
      );
    },
    { timeout: 90_000, every: 400 }
  );
  // Every entry is there once, in order. The timeline mounts a window of
  // rows around the view, as v1.9.3 did, so the entries are read as the view
  // goes down through the history: the rows on screen at each step run in
  // order, each step starts no later than right after where the one before
  // ended and goes no further back, from the first entry until the newest
  // one comes into view. Rows mounted but not on screen do not count.
  const entriesOnScreen = () =>
    timeline.evaluate((scroll) => {
      const view = scroll.getBoundingClientRect();
      return Array.from(scroll.querySelectorAll('[data-item-id]'))
        .filter((row) => !row.closest('[data-event-preview]'))
        .filter((row) => {
          const box = row.getBoundingClientRect();
          return box.bottom > view.top && box.top < view.bottom;
        })
        .map((row) => row.innerText)
        .filter((text) => !text.includes('a look back'))
        .map((text) => /entry (\d+)/.exec(text)?.[1])
        .filter(Boolean)
        .map(Number);
    });
  await timeline.evaluate((scroll) => {
    // eslint-disable-next-line no-param-reassign
    scroll.scrollTop = 0;
  });
  let readUpTo = 0;
  for (let step = 0; step < 400 && readUpTo < HISTORY; step += 1) {
    // eslint-disable-next-line no-await-in-loop
    const visibleNow = [...new Set(await entriesOnScreen())];
    if (visibleNow.length > 0) {
      visibleNow.forEach((entry, index) => {
        if (index > 0) {
          assert.equal(
            entry,
            visibleNow[index - 1] + 1,
            `entries in order: ${visibleNow.join(' ')}`
          );
        }
      });
      assert.ok(
        visibleNow[0] <= readUpTo + 1,
        `entries skipped: read up to ${readUpTo}, then ${visibleNow.join(' ')}`
      );
      assert.ok(
        visibleNow[visibleNow.length - 1] >= readUpTo,
        `the view went back: read up to ${readUpTo}, then ${visibleNow.join(' ')}`
      );
      readUpTo = visibleNow[visibleNow.length - 1];
    }
    // eslint-disable-next-line no-await-in-loop
    await timeline.evaluate((scroll) => {
      // eslint-disable-next-line no-param-reassign
      scroll.scrollTop += scroll.clientHeight * 0.5;
    });
    // eslint-disable-next-line no-await-in-loop
    await page.waitForTimeout(150);
  }
  assert.equal(readUpTo, HISTORY, 'the newest entry came into view');

  // A view taller than the newest rows (a tall screen, zoomed out) still
  // reaches the older ones: the window grows back while it follows.
  const normalSize = page.viewportSize();
  await page.goto(`${base}/#/home/`);
  await page.locator(`[data-room-id="${archive}"]`).getByText('Archive', { exact: true }).click();
  await message(`entry ${HISTORY}`).first().waitFor(PATIENCE);
  await page.setViewportSize({ width: normalSize.width, height: 12000 });
  await timeline.getByText('This is the start of the conversation.').waitFor(PATIENCE);
  // The replies to it say it too.
  await timeline.getByText('entry 1', { exact: true }).first().waitFor(PATIENCE);
  // The room's intro says when it was created in the date format chosen in
  // Settings > Appearance (D MMM YYYY by default), and follows a change of it.
  const created = timeline.getByText(/^Created by .* on /);
  const today = await page.evaluate(() => {
    const now = new Date();
    const two = (n) => String(n).padStart(2, '0');
    return {
      plain: `${now.getDate()} ${now.toLocaleDateString('en-US', {
        month: 'short',
      })} ${now.getFullYear()}`,
      iso: `${now.getFullYear()}-${two(now.getMonth() + 1)}-${two(now.getDate())}`,
    };
  });
  await eventually(async () => (await created.innerText()).includes(` on ${today.plain} `));
  const dateFormat = (format) =>
    page.evaluate((value) => {
      const settings = JSON.parse(localStorage.getItem('settings') ?? '{}');
      localStorage.setItem('settings', JSON.stringify({ ...settings, dateFormatString: value }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'settings' }));
    }, format);
  await dateFormat('YYYY-MM-DD');
  await eventually(async () => (await created.innerText()).includes(` on ${today.iso} `));
  await dateFormat('D MMM YYYY');
  await eventually(async () => (await created.innerText()).includes(` on ${today.plain} `));
  await page.setViewportSize(normalSize);

  // In an encrypted room nothing readable reaches the homeserver: neither the
  // text nor the file. This device reads both back.
  const vault = await me.createRoom({
    name: 'Vault',
    preset: 'private_chat',
    initial_state: [
      { type: 'm.room.encryption', state_key: '', content: { algorithm: 'm.megolm.v1.aes-sha2' } },
    ],
  });
  await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  // The first encrypted room asks about link previews, and takes the focus.
  await waitForLinkPreviewsOff(page, PATIENCE);
  await composer.click();
  await page.keyboard.type('the combination is 12-34');
  await page.keyboard.press('Enter');
  await message('the combination is 12-34').waitFor(PATIENCE);
  await attach('blueprint.png', [90, 60, 200]);
  await composer.click();
  await page.keyboard.press('Enter');
  const blueprint = timeline.locator('img[alt="blueprint.png"]');
  await blueprint.waitFor(PATIENCE);
  await eventually(() => blueprint.evaluate((img) => img.complete && img.naturalWidth > 0));
  const stored = await eventually(async () => {
    const events = (await me.latest(vault, 20)).filter(
      (event) => event.sender === me.userId && event.state_key === undefined
    );
    return events.length >= 2 ? events : undefined;
  });
  assert.ok(
    stored.every((event) => event.type === 'm.room.encrypted'),
    `sent in the clear: ${stored.map((event) => event.type)}`
  );
  assert.ok(!JSON.stringify(stored).includes('combination'));

  // A poll there too: its maker may change it while nobody has voted, until
  // it ends; where it was ended, its final results show. Neither the poll
  // nor its end reaches the homeserver readable.
  await composer.click();
  await page.keyboard.type('/poll');
  await page.locator('button').getByText('/poll', { exact: true }).click(PATIENCE);
  await page.keyboard.press('Enter');
  await page.getByPlaceholder('Ask a question…').fill('Which lock?');
  await page.getByPlaceholder('Option 1').fill('Brass');
  await page.getByPlaceholder('Option 2').fill('Steel');
  await page.getByRole('button', { name: 'Create poll', exact: true }).click();
  const vaultPoll = timeline.getByTestId('poll').filter({ hasText: 'Which lock?' });
  await vaultPoll.getByText('Edit', { exact: true }).waitFor(PATIENCE);
  await vaultPoll.getByText('End poll', { exact: true }).click();
  await page.getByRole('button', { name: 'End poll', exact: true }).last().click();
  await vaultPoll.getByText('Poll ended').waitFor(PATIENCE);
  assert.equal(await vaultPoll.getByText('Edit', { exact: true }).count(), 0);
  const vaultResults = timeline.getByTestId('poll-results');
  await vaultResults.getByText('Final results').waitFor(PATIENCE);
  await vaultResults.getByText('Which lock?').waitFor(PATIENCE);
  await vaultResults.getByText(/· 0 votes$/).waitFor(PATIENCE);
  assert.equal(await vaultResults.count(), 1);
  const sealed = await eventually(async () => {
    const events = (await me.latest(vault, 20)).filter(
      (event) => event.sender === me.userId && event.state_key === undefined
    );
    return events.length >= 4 ? events : undefined;
  });
  assert.ok(
    sealed.every((event) => event.type === 'm.room.encrypted'),
    `sent in the clear: ${sealed.map((event) => event.type)}`
  );

  // Coming back to the first room finds it as it was left.
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await message('yes, all green').waitFor(PATIENCE);

  // Copy Link writes the room's link within the click, as v1.9.3 did, with
  // the servers it routes through (the room has no address).
  const copiedLink = async () => {
    await page.evaluate(() => {
      window.copies = [];
    });
    await page.getByRole('button', { name: 'More options' }).click();
    await page.getByText('Copy Link', { exact: true }).click();
    const [copied] = await eventually(async () => {
      const copies = await page.evaluate(() => window.copies);
      return copies.length > 0 ? copies : undefined;
    });
    assert.ok(copied.inClick, 'the link was copied after the click');
    return copied;
  };
  const copiedText = () => eventually(async () => page.evaluate(() => window.copies[0]?.text));
  const viaLink = `https://matrix.to/#/${talk}?via=`;
  await copiedLink();
  const linked = await copiedText();
  assert.ok(linked.startsWith(viaLink), `copied ${linked}`);

  // A click before the servers are known still writes within the click,
  // and the clipboard gets the link once they arrive, never one without
  // them. Here the lookup made when the room shows is held, as on a slow
  // device.
  await page.evaluate(() => {
    window.holdVia = true;
  });
  await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await message('yes, all green').waitFor(PATIENCE);
  await eventually(async () => (await page.evaluate(() => window.heldVia())) > 0);
  const pendingLookups = await page.evaluate(() => window.heldVia());
  const early = await copiedLink();
  assert.equal(early.text, undefined, `copied ${early.text} before the servers were known`);
  assert.equal(await page.evaluate(() => window.heldVia()), pendingLookups);
  await page.evaluate(() => window.releaseVia());
  const late = await copiedText();
  assert.ok(late.startsWith(viaLink), `copied ${late}`);

  if (browserName === 'chromium') {
    await eventually(
      async () => (await page.evaluate(() => navigator.clipboard.readText())) === late
    );
  }

  // An empty routing lookup must fail in both menus, even if a clipboard
  // write has already been opened while waiting for the result. The room is
  // opened anew, as servers once found for it are kept while it shows.
  await page.locator(`[data-room-id="${vault}"]`).getByText('Vault', { exact: true }).click();
  await page.getByTestId('room-title').getByText('Vault', { exact: true }).waitFor(PATIENCE);
  await page.evaluate(() => {
    window.emptyVia = true;
    window.copies = [];
  });
  await page.locator(`[data-room-id="${talk}"]`).getByText('Talk', { exact: true }).click();
  await message('yes, all green').waitFor(PATIENCE);
  // The bar itself, after what is announced of it.
  const failure = page.getByText('Could not copy the link to the room.').last();
  const dismissFailure = async () => {
    await failure.waitFor(PATIENCE);
    assert.ok((await page.evaluate(() => window.copies)).every((copy) => copy.text === undefined));
    await failure.locator('../..').getByRole('button', { name: 'Dismiss' }).click();
  };
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByText('Copy Link', { exact: true }).click();
  await dismissFailure();
  await page.locator(`[data-room-id="${talk}"]`).click({ button: 'right' });
  await page.getByText('Copy Link', { exact: true }).click();
  await dismissFailure();
  await page.evaluate(() => {
    window.emptyVia = false;
  });

  // Recent mentions lists what others wrote to the account, as the timeline
  // shows it, and opens it where it stands. Names count on request.
  const localpart = me.userId.slice(1).split(':')[0];
  const shout = await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.text',
    body: `${localpart}: the release is out`,
    format: 'org.matrix.custom.html',
    formatted_body: `<a href="https://matrix.to/#/${me.userId}">${localpart}</a>: the release is out`,
    'm.mentions': { user_ids: [me.userId] },
  });
  const ask = await friend.sendEvent(talk, 'm.room.message', {
    msgtype: 'm.text',
    body: `ask ${localpart} about the keys`,
    'm.mentions': {},
  });
  await message(`ask ${localpart} about the keys`).waitFor(PATIENCE);
  await page.getByRole('button', { name: 'Recent mentions' }).click();
  const mentions = page.getByRole('complementary', { name: 'Recent Mentions' });
  const shoutCard = mentions.locator(`[data-beside-row="${shout}"]`);
  await shoutCard.getByText('the release is out', { exact: false }).waitFor(PATIENCE);
  assert.equal(await mentions.locator(`[data-beside-row="${ask}"]`).count(), 0);
  const nameSwitch = mentions.getByRole('switch', { name: 'Also messages with my name' });
  await nameSwitch.click();
  await mentions
    .locator(`[data-beside-row="${ask}"]`)
    .getByText('about the keys', { exact: false })
    .waitFor(PATIENCE);
  await nameSwitch.click();
  await mentions.locator(`[data-beside-row="${ask}"]`).waitFor({ state: 'detached', ...PATIENCE });
  await shoutCard.getByRole('button', { name: /^Go to the message/ }).click();
  await eventually(() => page.url().includes(encodeURIComponent(shout)), PATIENCE);
  await shoutCard.waitFor(PATIENCE);
  await mentions.getByRole('button', { name: 'Close', exact: true }).click();
  await mentions.waitFor({ state: 'detached', ...PATIENCE });

  // A link the browser refuses to put on the clipboard is not copied in
  // silence: the user is told.
  await page.evaluate(() => {
    window.refuseClipboard = true;
  });
  await page.getByRole('button', { name: 'More options' }).click();
  await page.getByText('Copy Link', { exact: true }).click();
  await page.getByText('Could not copy the link to the room.').waitFor(PATIENCE);
  await page.evaluate(() => {
    window.refuseClipboard = false;
  });

  assert.deepEqual(errors, []);
};

try {
  const context = await browser.newContext();
  await context.addInitScript(() => {
    const timelineActions = [];
    Reflect.set(window, 'timelineActions', timelineActions);
    for (const transport of [Worker, MessagePort]) {
      const send = transport.prototype.postMessage;
      transport.prototype.postMessage = function postMessage(message, ...rest) {
        if (message?.t === 'req' && /^timeline\.(react|edit|redact)$/.test(message.method)) {
          const { roomId, focus, showHidden } = message.params;
          timelineActions.push({ method: message.method, roomId, focus, showHidden });
        }
        send.call(this, message, ...rest);
      };
    }
  });
  if (browserName === 'chromium')
    await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  // The test homeserver is the app's only and default one, so that no step
  // of the suite looks up a public homeserver.
  await context.route('**/config.json', (route) =>
    route.fulfill({
      json: {
        defaultHomeserver: 0,
        homeserverList: [homeserver],
        allowCustomHomeservers: false,
        hashRouter: { enabled: true, basename: '/' },
      },
    })
  );
  // While `window.refuseClipboard` is set, the browser refuses every write
  // to the clipboard, as it does when a copy follows the click too late.
  // `window.copies` records each write, and whether it was made within a
  // click: between the click's first and last listener on the window. A
  // write of an item that becomes its text later records the text when it
  // is there. While `window.holdVia` is set, the page's lookups of a room's
  // routing servers (`room.via`) wait for `window.releaseVia()`.
  await context.addInitScript((realClipboard) => {
    window.emptyVia = false;
    window.refuseClipboard = false;
    window.copies = [];
    let clicking = false;
    window.addEventListener(
      'click',
      () => {
        clicking = true;
      },
      true
    );
    window.addEventListener('click', () => {
      clicking = false;
    });
    const { clipboard } = navigator;
    if (clipboard) {
      const writeText = clipboard.writeText.bind(clipboard);
      clipboard.writeText = (text) => {
        window.copies.push({ text, inClick: clicking });
        if (window.refuseClipboard) {
          return Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
        }
        const attempt = writeText(text);
        return realClipboard ? attempt : attempt.catch(() => undefined);
      };
    }
    if (clipboard?.write) {
      const write = clipboard.write.bind(clipboard);
      clipboard.write = (items) => {
        const copy = { text: undefined, inClick: clicking };
        window.copies.push(copy);
        if (window.refuseClipboard) {
          return Promise.reject(new DOMException('Write permission denied.', 'NotAllowedError'));
        }
        const known = items[0].getType('text/plain').then((blob) => blob.text());
        known.then(
          (text) => {
            copy.text = text;
          },
          () => undefined
        );
        const attempt = write(items);
        return Promise.all([known, realClipboard ? attempt : attempt.catch(() => undefined)]).then(
          () => undefined
        );
      };
    }
    const execCommand = document.execCommand.bind(document);
    document.execCommand = (...args) => (window.refuseClipboard ? false : execCommand(...args));
    const workerMessage = Object.getOwnPropertyDescriptor(Worker.prototype, 'onmessage');
    if (workerMessage?.set) {
      Object.defineProperty(Worker.prototype, 'onmessage', {
        ...workerMessage,
        set(listener) {
          workerMessage.set.call(
            this,
            listener &&
              ((event) => {
                if (window.holdThumbnail && event.data?.type === 'complete' && event.data.jobId) {
                  window.releaseThumbnail = () => {
                    window.holdThumbnail = false;
                    window.releaseThumbnail = undefined;
                    listener.call(this, event);
                  };
                  return;
                }
                listener.call(this, event);
              })
          );
        },
      });
    }
    window.holdVia = false;
    const heldVia = [];
    window.heldVia = () => heldVia.length;
    window.releaseVia = () => {
      window.holdVia = false;
      heldVia.splice(0).forEach((send) => send());
    };
    [window.MessagePort, window.Worker].forEach((kind) => {
      const { postMessage } = kind.prototype;
      // eslint-disable-next-line no-param-reassign
      kind.prototype.postMessage = function post(message, ...rest) {
        if (message?.t === 'req' && message.method === 'room.via') {
          if (window.emptyVia) {
            queueMicrotask(() =>
              this.dispatchEvent(
                new MessageEvent('message', {
                  data: { t: 'res', id: message.id, ok: true, result: [] },
                })
              )
            );
            return undefined;
          }
          if (window.holdVia) {
            heldVia.push(() => postMessage.call(this, message, ...rest));
            return undefined;
          }
        }
        return postMessage.call(this, message, ...rest);
      };
    });
  }, browserName === 'chromium');
  const page = await context.newPage();
  await keepLinkPreviewsOff(page);
  page.on('pageerror', (error) => {
    // WebKit reports a resize notification deferred to a later frame here.
    if (
      browserName === 'webkit' &&
      error.message === 'ResizeObserver loop completed with undelivered notifications.'
    ) {
      consoleLines.push(error.message);
      return;
    }
    errors.push(error.message);
  });
  page.on('console', (message) => consoleLines.push(`${message.type()}: ${message.text()}`));
  try {
    await run(page);
  } catch (error) {
    // What the page showed when a step failed says more than the failure.
    const text = await page.evaluate(() => document.body.innerText).catch(() => '');
    const lines = consoleLines.filter((line) => !line.includes('externalized')).slice(-15);
    console.error(['URL', page.url()].join(': '));
    console.error(['PAGE', text.slice(-1500)].join(': '));
    console.error(['ERRORS', JSON.stringify(errors)].join(': '));
    console.error(['CONSOLE', ...lines].join(' | '));
    if (process.env.ROOM_TEST_SCREENSHOT) {
      await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT }).catch(() => undefined);
    }
    throw error;
  }
  if (process.env.ROOM_TEST_SCREENSHOT) {
    await page.screenshot({ path: process.env.ROOM_TEST_SCREENSHOT });
  }
  console.log(
    JSON.stringify({
      browser: browserName,
      read: true,
      write: true,
      media: true,
      files: true,
      encrypted: true,
      threads: true,
      polls: true,
      jumps: true,
      pins: true,
      paging: true,
      mentions: true,
      jumpToTime: true,
    })
  );
  await context.close();
} finally {
  await browser.close();
}
