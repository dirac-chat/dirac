// The card of a person in the whole app, on the mock backend: who it is,
// where it stands, what can be done and by whom, their banner, and how one
// changes one's own.

import assert from 'node:assert/strict';
import { drawnPicture } from './support/drawnPicture.mjs';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { PLACED_PHOTO, uploadsTell } from './support/placedPicture.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';
import { pressAsItComes, settled } from './support/pressAsItComes.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const DOV = '@dov:example.org';
const EDDA = '@edda:example.org';
const ROBIN = '@robin:example.org';
const GUEST = '@guest:elsewhere.example';
const HARBOR = '!harbor:example.org';
const at = `/home/${HARBOR}`;

const BANNER = 'chat.commet.profile_banner';
const ACCEPTED = 'm.banner_url';
const RED = [200, 40, 40];
const BLUE = [40, 60, 200];
const plain = (color) => drawnPicture(300, 100, () => color);
const pictures = { red: plain(RED), blue: plain(BLUE) };
const fields = { capabilities: { 'm.profile_fields': { enabled: true } } };

const card = (view) => view.page.getByTestId('user-profile');
const inCard = (view, name) => card(view).getByRole('button', { name, exact: true });
const face = (view, name) =>
  view.timeline.getByRole('button', { name: `Profile of ${name}`, exact: true }).first();
/** The row of someone in the member list, which stands right of everything else. */
const row = async (view, name) => {
  await view.page.getByText(/^\d+ Members$/).waitFor();
  // Whether they are there and what they say of themselves stands in it too.
  const buttons = view.page.getByRole('button', { name: new RegExp(name) });
  let index = -1;
  await eventually(
    async () => {
      const lefts = await buttons.evaluateAll((all) =>
        all.map((one) => one.getBoundingClientRect().left)
      );
      index = lefts.findIndex((left) => left > 1000);
      return index >= 0;
    },
    true,
    `${name} is in the list`
  );
  return buttons.nth(index);
};
/** Opens the card of someone in the member list. */
const open = async (view, name) => {
  await (await row(view, name)).click();
  await card(view)
    .getByRole('heading', { name: new RegExp(`^${name}`) })
    .waitFor();
};
const close = async (view) => {
  await view.page.keyboard.press('Escape');
  await card(view).waitFor({ state: 'detached' });
};
const menuOf = async (view, name) => {
  await inCard(view, `More about ${name}`).click();
  await view.page.getByRole('menu').waitFor();
};
const items = (view) => view.page.getByRole('menuitem').allInnerTexts();
const pick = async (view, name, item) => {
  await menuOf(view, name);
  await view.page.getByRole('menuitem', { name: item, exact: true }).click();
};
const question = (view) => view.page.getByTestId('profile-question');
/** Until a press on what just came counts: one before was meant for what stood there. */
const settle = (view) => settled(view.page);
/** Presses a button that does something about the person at once. */
const act = async (view, name) => {
  await inCard(view, name).waitFor();
  await settle(view);
  await inCard(view, name).click();
};
const answer = async (view, name) => {
  const button = question(view).getByRole('button', { name, exact: true });
  await button.waitFor();
  await settle(view);
  await button.click();
};
const banner = (view) => card(view).getByTestId('profile-banner');
const boxOf = (locator) => locator.boundingBox();
/** The requests the app made of the homeserver for profiles. */
const profilesAsked = async (view, method = 'GET') =>
  (await view.asked('raw.request'))
    .filter((one) => one.method === method && one.path.includes('/v3/profile/'))
    .map(({ path, body }) =>
      [decodeURIComponent(path.split('/profile/')[1]), body].filter(Boolean)
    );
/** Whether the picture with this color covers the place, by what is painted there. */
const colorAt = async (view, x, y) => {
  const shot = await view.page.screenshot({ clip: { x, y, width: 1, height: 1 } });
  return view.page.evaluate(async (bytes) => {
    const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
    const context = new OffscreenCanvas(1, 1).getContext('2d');
    context.drawImage(bitmap, 0, 0);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  }, Array.from(shot));
};
const isNear = (color, wanted) => color.every((part, index) => Math.abs(part - wanted[index]) < 12);
const bannerIs = (view, color) =>
  eventually(
    async () => {
      const box = await boxOf(card(view));
      return isNear(await colorAt(view, Math.round(box.x + 100), Math.round(box.y + 6)), color);
    },
    true,
    `the banner is ${color}`
  );

await mainViewSuite((check) => {
  check('it says who someone is, and copies their address', { at }, async (view) => {
    const { page } = view;
    await view.world('setPresence', { [ADA]: 'online' }, { [ADA]: 'At the pier' });
    await open(view, 'Ada Quill');
    await card(view).getByText('At the pier', { exact: true }).waitFor();
    await card(view).getByRole('img', { name: 'Online', exact: true }).waitFor();
    await card(view).getByText('Role in Harbor Plans', { exact: true }).waitFor();
    await card(view).getByText('Admin', { exact: true }).waitFor();
    assert.equal(
      await card(view)
        .getByRole('img', { name: /^Account:/ })
        .count(),
      0
    );
    await card(view).getByRole('button', { name: ADA }).click();
    await view.copies(ADA);
    await card(view).getByText('Copied', { exact: true }).waitFor();
    await card(view).getByText(ADA, { exact: true }).waitFor();

    await view.world('setPresence', { [ADA]: 'unavailable' });
    await card(view).getByRole('img', { name: 'Away', exact: true }).waitFor();
    // The list beside it says the same word.
    const listed = await row(view, 'Ada Quill');
    assert.equal(await listed.getAttribute('aria-description'), 'Away');
    await view.world('setPresence', { [ADA]: 'offline' }, { [ADA]: 'Asleep' });
    await card(view).getByRole('img', { name: 'Offline', exact: true }).waitFor();

    await view.world('setVouch', ADA, { hasIdentity: true, verified: true });
    await card(view).getByRole('img', { name: 'Verified', exact: true }).waitFor();
  });

  check('it stands beside what was pressed, and gives the focus back', { at }, async (view) => {
    const { page } = view;
    const pressed = view.timeline.getByRole('button', { name: 'Robin Vale', exact: true }).last();
    const picture = face(view, 'Cleo Marsh');
    await picture.waitFor();
    await picture.focus();
    await page.keyboard.press('Enter');
    await card(view).waitFor();
    const from = await boxOf(picture);
    const box = await boxOf(card(view));
    assert.ok(Math.abs(from.y - (box.y + box.height) - 10) <= 1, 'ten pixels above it');
    const focused = () =>
      card(view).evaluate((element) => element.contains(document.activeElement));
    assert.equal(await focused(), true, 'the card has the focus');
    for (let step = 0; step < 12; step += 1) {
      await page.keyboard.press('Tab');
      assert.equal(await focused(), true, 'and keeps it');
    }
    await close(view);
    await eventually(
      () => picture.evaluate((element) => element === document.activeElement),
      true,
      'the focus is back'
    );

    // From the list it hangs at the height of the row, left of it.
    await open(view, 'Ada Quill');
    const listed = await boxOf(await row(view, 'Ada Quill'));
    const beside = await boxOf(card(view));
    assert.ok(beside.x + beside.width <= listed.x + 1, 'left of the list');
    // A press beside it closes it.
    await page.mouse.click(700, 5);
    await card(view).waitFor({ state: 'detached' });
    assert.ok(await pressed.count());
  });

  check(
    'a small window has all of it',
    { at, screen: { viewport: { width: 1000, height: 420 } } },
    async (view) => {
      await face(view, 'Cleo Marsh').click();
      await card(view).waitFor();
      await card(view)
        .getByRole('button', { name: /mutual rooms/ })
        .click();
      await view.page.waitForTimeout(100);
      const within = async () => {
        const { x, y, width, height } = await boxOf(card(view));
        return x >= 9 && y >= 9 && x + width <= 991 && y + height <= 411;
      };
      await eventually(within, true, 'within the window');
    }
  );

  check('a message goes to the chat there is, or starts one', { at }, async (view) => {
    await open(view, 'Ada Quill');
    await inCard(view, 'Message').click();
    await card(view).waitFor({ state: 'detached' });
    await eventually(() => view.title.innerText(), 'Ada Quill');

    await view.openRoom('Harbor Plans');
    await open(view, 'Bram Tenfold');
    await inCard(view, 'Message').click();
    await card(view).waitFor({ state: 'detached' });
    await eventually(
      () => view.page.evaluate(() => window.location.hash.includes('userId=')),
      true
    );
    assert.ok(decodeURIComponent(view.page.url()).includes(BRAM));
    // Picked here: Enter starts the chat.
    await eventually(
      () => view.page.evaluate(() => document.activeElement?.getAttribute('aria-label')),
      'New chat with Bram Tenfold'
    );
  });

  check('its other ways out close it and lead there', { at }, async (view) => {
    const { page } = view;
    await open(view, 'Dov Ashby');
    await pick(view, 'Dov Ashby', 'Permissions');
    await card(view).waitFor({ state: 'detached' });
    const settings = page.getByTestId('settings');
    await settings.getByRole('heading', { level: 1, name: 'Permissions' }).waitFor();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });

    await open(view, 'Robin Vale');
    await inCard(view, 'Edit your profile').click();
    await card(view).waitFor({ state: 'detached' });
    await settings.getByRole('textbox', { name: 'Display name' }).waitFor();
    await page.keyboard.press('Escape');
    await settings.waitFor({ state: 'detached' });

    await open(view, 'Dov Ashby');
    await pick(view, 'Dov Ashby', 'Rooms on example.org');
    await card(view).waitFor({ state: 'detached' });
    await eventually(() => page.url().includes('/explore/example.org'), true, page.url());
  });

  check('the menu has what can be done, and nothing else', { at }, async (view) => {
    const about = ['Copy user link', 'Rooms on example.org', 'Open in Browser'];
    const between = ['Hide media', 'Block mentions', 'Block', 'Report…'];
    await open(view, 'Dov Ashby');
    await menuOf(view, 'Dov Ashby');
    await eventually(
      () => items(view),
      [...about, 'Verify…', ...between, 'Permissions', 'Kick…', 'Ban…']
    );
    assert.deepEqual(await unevenButtons(view.page), []);
    await view.page.getByRole('menuitem', { name: 'Copy user link' }).click();
    await view.copies(`https://matrix.to/#/${DOV}`);
    await close(view);

    // Nobody puts out who stands above them.
    await view.world('setVouch', ADA, { hasIdentity: true, verified: true });
    await open(view, 'Ada Quill');
    await menuOf(view, 'Ada Quill');
    await eventually(() => items(view), [...about, ...between, 'Permissions']);
    await view.page.keyboard.press('Escape');
    await close(view);

    await open(view, 'Robin Vale');
    await menuOf(view, 'Robin Vale');
    await eventually(() => items(view), [...about, 'Permissions']);
    await view.page.keyboard.press('Escape');
    assert.equal(
      await card(view)
        .getByText(/mutual room/i)
        .count(),
      0
    );
    assert.equal(await card(view).getByText('Add banner').count(), 0, 'the homeserver has none');
  });

  check('kicking and banning are asked about first', { at }, async (view) => {
    await open(view, 'Dov Ashby');
    await pick(view, 'Dov Ashby', 'Kick…');
    await question(view).getByText('Kick Dov Ashby from Harbor Plans?', { exact: true }).waitFor();
    assert.deepEqual(await unevenButtons(view.page), []);
    assert.deepEqual(await view.asked('room.kick'), [], 'nothing is done yet');
    await answer(view, 'Cancel');
    await inCard(view, 'Message').waitFor();
    assert.equal(
      await card(view).evaluate((element) => element.contains(document.activeElement)),
      true,
      'the focus stays on the card'
    );

    await pick(view, 'Dov Ashby', 'Kick…');
    await question(view).waitFor();
    const focusedField = () =>
      question(view)
        .getByLabel('Reason')
        .evaluate((element) => element === document.activeElement);
    await eventually(focusedField, true, 'the reason can be typed at once');
    await view.page.waitForTimeout(100);
    assert.equal(await focusedField(), true, 'and the menu does not take the focus back');
    await view.world('refuse', 'room.kick', 'You cannot do that');
    await view.page.keyboard.type('Too loud');
    await settle(view);
    await view.page.keyboard.press('Enter');
    await question(view).getByRole('alert').getByText('You cannot do that').waitFor();
    await eventually(() => question(view).getByLabel('Reason').inputValue(), 'Too loud');
    await view.world('allow', 'room.kick');
    await answer(view, 'Kick');
    await card(view).getByText('Kicked from Harbor Plans', { exact: true }).waitFor();
    assert.deepEqual((await view.asked('room.kick')).at(-1), {
      roomId: HARBOR,
      userId: DOV,
      reason: 'Too loud',
    });
    await card(view)
      .getByText(/^By Robin Vale, /)
      .waitFor();
    await card(view).getByText('“Too loud”', { exact: true }).waitFor();

    // Back in, and banned.
    await card(view).getByLabel('Reason').fill('Sorry');
    await act(view, 'Invite');
    await card(view).getByText('Invited to Harbor Plans', { exact: true }).waitFor();
    await view.askedFor('room.invite', { roomId: HARBOR, userId: DOV, reason: 'Sorry' });
    await act(view, 'Cancel invite');
    await card(view).getByText('Kicked from Harbor Plans', { exact: true }).waitFor();
    await view.world('setMembership', HARBOR, DOV, 'joined', DOV);
    await pick(view, 'Dov Ashby', 'Ban…');
    await answer(view, 'Ban');
    await card(view).getByText('Banned from Harbor Plans', { exact: true }).waitFor();
    await view.askedFor('room.ban', { roomId: HARBOR, userId: DOV });
    await act(view, 'Unban');
    await card(view).getByText('Not in Harbor Plans', { exact: true }).waitFor();

    // Someone who asked to join is let in with an invitation.
    await view.world('setMembership', HARBOR, DOV, 'knocked', DOV);
    await card(view).getByText('Asked to join Harbor Plans', { exact: true }).waitFor();
    await act(view, 'Invite');
    await card(view).getByText('Invited to Harbor Plans', { exact: true }).waitFor();
  });

  check('a press made before its menu changed blocks nobody', { at }, async (view) => {
    await view.world('setVouch', BRAM, { hasIdentity: true, verified: true });
    await open(view, 'Bram Tenfold');
    await menuOf(view, 'Bram Tenfold');
    assert.equal(await view.page.getByRole('menuitem', { name: 'Verify…' }).count(), 0);
    await settle(view);
    // What can be done about them is known late, and pushes the rest down.
    await pressAsItComes(
      view.page,
      'Block',
      `window.world.setVouch('${BRAM}', { hasIdentity: true, verified: false })`,
      'Verify…'
    );
    await settled(view.page);
    assert.deepEqual(await view.asked('user.ignore'), []);
    await view.page.getByRole('menuitem', { name: 'Block', exact: true }).click();
    await view.askedFor('user.ignore', { userIds: [BRAM] });
  });

  check('nor one made before its sheet grew at the end', { at, phone: true }, async (view) => {
    await view.world('setPowers', HARBOR, { users: { [ADA]: 100 } });
    await face(view, 'Bram Tenfold').tap();
    await menuOf(view, 'Bram Tenfold');
    const item = (name) => view.page.getByRole('menuitem', { name, exact: true });
    assert.equal(await item('Kick…').count(), 0);
    await settled(view.page);
    const before = await boxOf(item('Block'));
    const powers = JSON.stringify({ users: { [ADA]: 100, [ROBIN]: 100 } });
    await pressAsItComes(
      view.page,
      'Block',
      `window.world.setPowers('${HARBOR}', ${powers})`,
      'Kick…'
    );
    await settled(view.page);
    assert.ok((await boxOf(item('Block'))).y < before.y, 'it went up');
    assert.deepEqual(await view.asked('user.ignore'), []);
    await item('Block').tap();
    await view.askedFor('user.ignore', { userIds: [BRAM] });
  });

  check('blocking, mentions and media are done at once', { at }, async (view) => {
    await open(view, 'Bram Tenfold');
    await pick(view, 'Bram Tenfold', 'Block mentions');
    await view.askedFor('notifications.setBlockedMention', { userId: BRAM, blocked: true });
    await pick(view, 'Bram Tenfold', 'Allow mentions');
    await pick(view, 'Bram Tenfold', 'Hide media');
    await pick(view, 'Bram Tenfold', 'Unhide media');
    await view.world('refuse', 'user.ignore', 'The server is busy');
    await pick(view, 'Bram Tenfold', 'Block');
    await card(view).getByRole('alert').getByText('The server is busy').waitFor();
    await view.world('allow', 'user.ignore');
    await pick(view, 'Bram Tenfold', 'Block');
    await card(view).getByText('You blocked them', { exact: true }).waitFor();
    assert.equal(await card(view).getByRole('alert').count(), 0);
    await act(view, 'Unblock');
    await card(view).getByText('You blocked them').waitFor({ state: 'detached' });
    await view.askedFor('user.unignore', { userIds: [BRAM] });
  });

  check('a report needs its reason', { at }, async (view) => {
    await open(view, 'Bram Tenfold');
    await pick(view, 'Bram Tenfold', 'Report…');
    await answer(view, 'Report');
    const sent = async () =>
      (await view.asked('raw.request')).filter(({ path }) => path.endsWith('/report'));
    assert.deepEqual(await sent(), [], 'nothing without a reason');
    await question(view).getByLabel('Reason').fill('Spam');
    await answer(view, 'Report');
    await card(view).getByText('Report sent.', { exact: true }).waitFor();
    assert.deepEqual(
      (await sent()).map(({ body }) => body),
      [{ reason: 'Spam' }]
    );
    await inCard(view, 'Close').click();
    await inCard(view, 'Message').waitFor();
  });

  check('a role is given up to one’s own', { at }, async (view) => {
    const role = (name) => inCard(view, `Role: ${name}`);
    const roles = view.page.getByRole('menuitemradio');
    const levels = async () =>
      (await view.asked('room.setState'))
        .filter(({ type }) => type === 'm.room.power_levels')
        .map(({ content }) => content.users);
    await open(view, 'Dov Ashby');
    await role('Member').click();
    await eventually(() => roles.allInnerTexts(), ['Moderator', 'Member']);
    await roles.getByText('Moderator').click();
    // Afterwards they are as powerful: that cannot be undone.
    await question(view)
      .getByText('Give Dov Ashby the same permissions as you?', { exact: true })
      .waitFor();
    await answer(view, 'Make Moderator');
    await card(view).getByText('Moderator', { exact: true }).waitFor();
    assert.deepEqual(await levels(), [{ [ADA]: 100, [ROBIN]: 50, [DOV]: 50 }]);
    await role('Moderator').waitFor({ state: 'detached' });
    await close(view);

    await open(view, 'Robin Vale');
    await role('Moderator').click();
    await roles.getByText('Member').click();
    await question(view).getByText('Become Member?', { exact: true }).waitFor();
    await answer(view, 'Cancel');
    assert.equal((await levels()).length, 1);
  });

  check('a role goes onto the levels the homeserver has at that moment', { at }, async (view) => {
    const LEVELS = 'm.room.power_levels';
    const written = async () =>
      (await view.asked('room.setState'))
        .filter(({ type }) => type === LEVELS)
        .map(({ content }) => content);
    const give = async (from, to) => {
      await inCard(view, `Role: ${from}`).click();
      await view.page.getByRole('menuitemradio').getByText(to).click();
    };
    await view.world('setPowers', HARBOR, { users: { [ADA]: 100, [ROBIN]: 100 } });
    await open(view, 'Dov Ashby');
    // Not read, they are not taken for none.
    await view.world('refuse', 'raw.request', 'Bad gateway');
    await give('Member', 'Moderator');
    await card(view)
      .getByRole('alert')
      .getByText('Couldn’t read the current settings. Nothing changed. Bad gateway')
      .waitFor();
    assert.deepEqual(await written(), []);
    // Somebody else changed them, and the app has not heard of it yet.
    await view.world('allow', 'raw.request');
    const there = { ban: 100, users: { [ADA]: 100, [ROBIN]: 100, [BRAM]: 50 } };
    await view.world('setLevelsThere', HARBOR, there);
    await give('Member', 'Moderator');
    await inCard(view, 'Role: Moderator').waitFor();
    assert.deepEqual(await written(), [{ ban: 100, users: { ...there.users, [DOV]: 50 } }]);
    assert.equal(await card(view).getByRole('alert').count(), 0);
  });

  check(
    'why a role could not be given stands beside the role',
    { at, screen: { viewport: { width: 1000, height: 420 } } },
    async (view) => {
      const { page } = view;
      await view.world('setPowers', HARBOR, { users: { [ADA]: 100, [ROBIN]: 100 } });
      await face(view, 'Cleo Marsh').click();
      await card(view)
        .getByRole('button', { name: /mutual rooms/ })
        .click();
      const role = inCard(view, 'Role: Member');
      await role.scrollIntoViewIfNeeded();
      await view.world('refuse', 'room.setState', 'You may not set this level');
      await role.click();
      await page.getByRole('menuitemradio').getByText('Moderator').click();
      const why = card(view).getByRole('alert').getByText('You may not set this level');
      await why.waitFor();
      await page.getByRole('menu').waitFor({ state: 'detached' });
      const [button, words] = [await boxOf(role), await boxOf(why)];
      const below = words.y - (button.y + button.height);
      assert.ok(below >= 0 && below < 24, `under the role: ${below}`);
      await view.world('allow', 'room.setState');
      await role.click();
      await page.getByRole('menuitemradio').getByText('Moderator').click();
      await inCard(view, 'Role: Moderator').waitFor();
      assert.equal(await why.count(), 0);
    }
  );

  check('someone who is not in the room is shown by their profile', { at }, async (view) => {
    await view.world('setProfile', GUEST, { displayname: 'Greta Holm' });
    const content = {
      msgtype: 'm.text',
      body: 'Ask Greta',
      format: 'org.matrix.custom.html',
      formatted_body: `Ask <a href="https://matrix.to/#/${GUEST}">Greta</a>`,
    };
    await view.world('push', HARBOR, {
      id: '$ask',
      sender: ADA,
      body: { t: 'message', eventType: 'm.room.message', content },
    });
    await view.timeline.locator(`[data-mention-id="${GUEST}"]`).click();
    await card(view).getByRole('heading', { name: 'Greta Holm', exact: true }).waitFor();
    await card(view).getByText('Not in Harbor Plans', { exact: true }).waitFor();
    assert.equal(
      await card(view)
        .getByText(/^Role in/)
        .count(),
      0
    );
    await menuOf(view, 'Greta Holm');
    await view.page.getByRole('menuitem', { name: 'Rooms on elsewhere.example' }).waitFor();
    // They can be kept out before they come, but not put out.
    await view.page.getByRole('menuitem', { name: 'Ban…' }).waitFor();
    assert.equal(await view.page.getByRole('menuitem', { name: 'Kick…' }).count(), 0);
  });

  check('the mutual rooms open into a list that leads there', { at }, async (view) => {
    await open(view, 'Ada Quill');
    const line = card(view).getByRole('button', { name: /^\d+ mutual rooms$/ });
    await line.click();
    assert.equal(await line.getAttribute('aria-expanded'), 'true');
    await card(view)
      .getByRole('button', { name: /Garden Club/ })
      .click();
    await card(view).waitFor({ state: 'detached' });
    await eventually(() => view.title.innerText(), 'Garden Club');
  });

  check(
    'with several accounts it says which one looks, not on one’s own',
    { at, start: { otherAccount: { userId: '@second:example.org', displayName: 'Second' } } },
    async (view) => {
      await open(view, 'Ada Quill');
      const looks = card(view).getByRole('img', { name: 'Account: Robin Vale', exact: true });
      await looks.waitFor();
      const [plate, picture] = await looks.evaluate((element) =>
        [element, element.firstElementChild].map((one) => {
          const { x, y, width, height } = one.getBoundingClientRect();
          return [x, y, width, height].map(Math.round);
        })
      );
      assert.deepEqual(picture, plate, 'the picture leaves a gap in its frame');
      await close(view);
      await open(view, 'Robin Vale');
      assert.equal(
        await card(view)
          .getByRole('img', { name: /^Account:/ })
          .count(),
        0
      );
    }
  );

  check(
    'a banner grows upwards, and is asked for once',
    { at, start: fields, pictures },
    async (view) => {
      await view.world('setProfile', ADA, {
        displayname: 'Ada Quill',
        [BANNER]: 'mxc://example.org/red',
      });
      await view.world('hold', 'raw.request');
      await open(view, 'Ada Quill');
      const name = card(view).getByRole('heading', { name: 'Ada Quill' });
      const before = [await boxOf(card(view)), await boxOf(name)];
      await view.world('release', 'raw.request');
      await banner(view).waitFor();
      await bannerIs(view, RED);
      await view.page.waitForTimeout(250);
      const after = [await boxOf(card(view)), await boxOf(name)];
      assert.ok(Math.abs(after[0].height - before[0].height - 53) <= 1, 'as high as a third');
      assert.ok(Math.abs(after[1].y - before[1].y) <= 1, 'the name stays where it is');
      // Its picture, and once a look at whether the file itself moves.
      const fetched = () => view.fetched.filter((one) => one.startsWith('red'));
      await eventually(() => fetched().length, 2);
      assert.match(fetched()[0], /width=800&height=600/);

      await close(view);
      await open(view, 'Ada Quill');
      assert.ok(Math.abs((await boxOf(card(view))).height - after[0].height) <= 1, 'high at once');
      await bannerIs(view, RED);
      assert.deepEqual(await profilesAsked(view), [[ADA]], 'one request');
      const capabilities = (await view.asked('raw.request')).filter(({ path }) =>
        path.endsWith('/capabilities')
      );
      assert.equal(capabilities.length, 1, 'the card asks no second time for them');
      assert.equal(fetched().length, 2, 'nothing is loaded again');

      // Hidden, the colors take its place and nothing moves.
      const shown = await boxOf(name);
      await pick(view, 'Ada Quill', 'Hide media');
      await banner(view).waitFor({ state: 'detached' });
      assert.deepEqual(await boxOf(name), shown);
      await pick(view, 'Ada Quill', 'Unhide media');
      await bannerIs(view, RED);
    }
  );

  check(
    'a banner shows also where pictures wait for a press',
    { at, start: fields, pictures, settings: { mediaAutoLoad: 'never' } },
    async (view) => {
      await view.world('setProfile', ADA, {
        displayname: 'Ada Quill',
        [BANNER]: 'mxc://example.org/red',
      });
      await open(view, 'Ada Quill');
      await banner(view).waitFor();
      await bannerIs(view, RED);
    }
  );

  check(
    'no answer about someone elsewhere is not taken for an empty profile',
    { at, start: fields, pictures },
    async (view) => {
      const { page } = view;
      /** Lets the page's clock jump ahead by so many minutes. */
      const later = (minutes) =>
        page.evaluate((ms) => {
          const { now } = Date;
          window.Date = new Proxy(Date, {
            get: (target, key) => (key === 'now' ? () => now() + ms : Reflect.get(target, key)),
          });
        }, minutes * 60_000);
      const asked = async () => (await profilesAsked(view)).length;
      const openGuest = async () => {
        await (await row(view, 'guest')).click();
        await card(view).waitFor();
      };
      await view.world('setMembership', HARBOR, GUEST, 'joined', GUEST);
      // As homeservers answer when they could not reach the one of the person.
      const nobody = { errcode: 'M_NOT_FOUND', status: 404 };
      await view.world('refuse', 'raw.request', 'Not fetched', 'matrix', nobody);
      await openGuest();
      await eventually(asked, 1);
      await close(view);
      await openGuest();
      await page.waitForTimeout(300);
      assert.equal(await asked(), 1, 'opened again at once it asks nothing');

      // The homeserver is back, and the card, still open, asks once more.
      await view.world('allow', 'raw.request');
      await view.world('setProfile', GUEST, { [BANNER]: 'mxc://example.org/red' });
      await banner(view).waitFor();
      await bannerIs(view, RED);
      assert.equal(await asked(), 2);
      await close(view);

      // It is out of reach again: what was known stays.
      await view.world('refuse', 'raw.request', 'Not fetched', 'matrix', nobody);
      await later(61);
      await openGuest();
      await eventually(asked, 3);
      await page.waitForTimeout(300);
      await bannerIs(view, RED);
      await close(view);

      // Someone without a banner may have one the next time.
      await view.world('allow', 'raw.request');
      // One's own card tells when the answer is there: one that comes only once
      // the clock has jumped would count as new.
      await open(view, 'Robin Vale');
      await inCard(view, 'Add banner').waitFor();
      assert.equal(await asked(), 4);
      await close(view);
      await view.world('setProfile', ROBIN, {
        displayname: 'Robin Vale',
        [BANNER]: 'mxc://example.org/blue',
      });
      await later(3);
      await open(view, 'Robin Vale');
      await bannerIs(view, BLUE);
      assert.equal(await asked(), 5);
    }
  );

  check('no banner is asked for where none would show', { at, pictures }, async (view) => {
    await view.page.waitForTimeout(100);
    await view.world('setMembership', HARBOR, EDDA, 'banned', ADA);
    await view.world('setAccountData', 'm.ignored_user_list', { ignored_users: { [BRAM]: {} } });
    await open(view, 'Bram Tenfold');
    await card(view).getByText('You blocked them').waitFor();
    await view.page.waitForTimeout(200);
    assert.deepEqual(await profilesAsked(view), []);
  });

  /** Presses the button on one's own banner and gives it a file. */
  const choose = async (view, name, file) => {
    const chooser = view.page.waitForEvent('filechooser');
    await inCard(view, name).click();
    await (await chooser).setFiles(file);
    await box(view).waitFor();
  };
  const box = (view) => view.page.getByTestId('banner-box');
  const inBox = (view, name) => box(view).getByRole('button', { name, exact: true });
  const image = (buffer, mimeType = 'image/png') => ({ name: 'picture', mimeType, buffer });
  /** The color in the middle of the last picture that went up, and its size. */
  const uploaded = (view) =>
    view.page.evaluate(async () => {
      const bytes = (await window.mockBackend.staged()).at(-1);
      const bitmap = await createImageBitmap(new Blob([new Uint8Array(bytes)]));
      const canvas = new OffscreenCanvas(bitmap.width, bitmap.height);
      const context = canvas.getContext('2d');
      context.drawImage(bitmap, 0, 0);
      const pixel = (x, y) => Array.from(context.getImageData(x, y, 1, 1).data.slice(0, 3));
      return {
        size: [bitmap.width, bitmap.height],
        middle: pixel(bitmap.width >> 1, bitmap.height >> 1),
        left: pixel(2, bitmap.height >> 1),
      };
    });
  // Red on the left, blue on the right.
  const halves = drawnPicture(600, 400, (x) => (x < 0.5 ? RED : BLUE));

  check('one’s own banner is added on the card', { at, start: fields }, async (view) => {
    const { page } = view;
    await open(view, 'Robin Vale');
    await choose(view, 'Add banner', image(halves));
    const stage = page.getByTestId('banner-stage');
    assert.equal(await stage.evaluate((one) => one === document.activeElement), true);
    assert.deepEqual(await unevenButtons(page), []);

    // Escape closes the box alone.
    await page.keyboard.press('Escape');
    await box(view).waitFor({ state: 'detached' });
    await inCard(view, 'Add banner').waitFor();
    assert.deepEqual(await profilesAsked(view, 'PUT'), []);

    await choose(view, 'Add banner', image(halves));
    // Nearer, and moved until only the right half is in the frame.
    const { x, y, width, height } = await boxOf(stage);
    await box(view).getByLabel('Zoom').fill('0.6');
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(x - width, y + height / 2, { steps: 4 });
    await page.mouse.up();
    await view.world('refuseProfile', 'M_PROFILE_TOO_LARGE');
    await inBox(view, 'Save').click();
    const full = 'Your profile has reached your homeserver’s size limit.';
    await box(view).getByRole('alert').getByText(full, { exact: true }).waitFor();
    await view.world('refuseProfile');
    await inBox(view, 'Try again').click();
    await box(view).waitFor({ state: 'detached' });
    await inCard(view, 'Change banner').waitFor();
    assert.equal((await view.asked('media.upload')).length, 1, 'uploaded once for both tries');
    const { size, left, middle } = await uploaded(view);
    assert.ok(Math.abs(size[0] / size[1] - 3) < 0.05, `3 to 1: ${size}`);
    assert.ok(isNear(left, BLUE) && isNear(middle, BLUE), 'the part in the frame');
    await bannerIs(view, BLUE);
    const url = 'mxc://example.org/uploaded-1';
    assert.deepEqual((await profilesAsked(view, 'PUT')).at(-1), [
      `${ROBIN}/${BANNER}`,
      { [BANNER]: url },
    ]);
    assert.deepEqual(view.fetched, [], 'the picture is not fetched back');
  });

  check(
    'a banner under the other name is replaced too',
    { at, start: { ...fields, ownPicture: 'mxc://example.org/blue' }, pictures },
    async (view) => {
      await view.world('setProfile', ROBIN, {
        displayname: 'Robin Vale',
        [ACCEPTED]: 'mxc://example.org/red',
      });
      await open(view, 'Robin Vale');
      await bannerIs(view, RED);
      await choose(view, 'Change banner', PLACED_PHOTO);
      // One's picture stands where it will cover the banner.
      await box(view).locator('img[data-image-loaded]').waitFor();
      await inBox(view, 'Save').click();
      await box(view).waitFor({ state: 'detached' });
      assert.deepEqual(
        (await profilesAsked(view, 'PUT')).map(([path]) => path).sort(),
        [`${ROBIN}/${BANNER}`, `${ROBIN}/${ACCEPTED}`].sort()
      );
      assert.deepEqual(await uploadsTell(view.page), [{ camera: false, place: false }]);
    }
  );

  check('a canceled upload changes nothing', { at, start: fields }, async (view) => {
    await open(view, 'Robin Vale');
    await choose(view, 'Add banner', image(halves));
    await view.world('hold', 'media.upload');
    await inBox(view, 'Save').click();
    await box(view).getByRole('status').getByText('Uploading…').waitFor();
    await inBox(view, 'Cancel').click();
    await box(view).waitFor({ state: 'detached' });
    await view.world('release', 'media.upload');
    await view.page.waitForTimeout(200);
    await inCard(view, 'Add banner').waitFor();
    assert.deepEqual(await profilesAsked(view, 'PUT'), []);

    // What is no picture says so, and there is nothing to save.
    await choose(view, 'Add banner', image(Buffer.from('no picture')));
    await box(view)
      .getByRole('alert')
      .getByText('Dirac cannot read this picture. Choose another one.')
      .waitFor();
    assert.equal(await inBox(view, 'Save').count(), 0);
  });

  check(
    'the button is not there where the homeserver takes no banner',
    {
      at,
      start: { capabilities: { 'm.profile_fields': { enabled: true, allowed: ['m.tz'] } } },
    },
    async (view) => {
      await open(view, 'Robin Vale');
      await eventually(async () => (await profilesAsked(view)).length, 1);
      await view.page.waitForTimeout(150);
      assert.equal(
        await card(view)
          .getByText(/(Add|Change) banner/)
          .count(),
        0
      );
    }
  );

  check(
    'on a phone it is a sheet, and Back closes one thing at a time',
    { at, phone: true, start: fields, pictures },
    async (view) => {
      const { page } = view;
      await view.world('setProfile', ADA, {
        displayname: 'Ada Quill',
        [BANNER]: 'mxc://example.org/red',
      });
      await face(view, 'Ada Quill').tap();
      await banner(view).waitFor();
      await bannerIs(view, RED);
      const sheet = await boxOf(card(view));
      assert.equal(sheet.width, 390);
      for (const name of ['Message', 'More about Ada Quill']) {
        const { height } = await boxOf(inCard(view, name));
        // A browser may tell of 40 pixels as 39.99997.
        assert.ok(Math.round(height) >= 40, `${name} is ${height} high`);
      }
      const more = inCard(view, 'More about Ada Quill');
      // Once the sheet has stopped moving.
      await page.waitForTimeout(600);
      const stands = await boxOf(more);
      await more.tap();
      await page.getByRole('menu').waitFor();
      await page.goBack();
      await page.getByRole('menu').waitFor({ state: 'detached' });
      await card(view).waitFor();
      // The focus comes back to it, and nothing slides for that.
      await more.evaluate((button) => {
        button.focus();
        button.scrollIntoView({ inline: 'center' });
      });
      assert.deepEqual(await boxOf(more), stands);
      await page.goBack();
      await card(view).waitFor({ state: 'detached' });
      await view.message('High tide is at noon').waitFor();

      // What is chosen in the menu is done, and its field can be typed into.
      await face(view, 'Bram Tenfold').tap();
      await inCard(view, 'More about Bram Tenfold').tap();
      await page.getByRole('menuitem', { name: 'Kick…' }).tap();
      const reason = question(view).getByLabel('Reason');
      await reason.waitFor();
      await page.waitForTimeout(700);
      assert.equal(await reason.evaluate((field) => field === document.activeElement), true);
      await page.goBack();
      await card(view).waitFor({ state: 'detached' });

      // One's own banner: Back closes the box, not the card.
      await face(view, 'Robin Vale').tap();
      const chooser = page.waitForEvent('filechooser');
      await inCard(view, 'Add banner').tap();
      await (await chooser).setFiles(image(halves));
      await box(view).waitFor();
      await page.waitForTimeout(400);
      assert.ok(Math.round((await boxOf(inBox(view, 'Save'))).height) >= 48);
      await page.goBack();
      await box(view).waitFor({ state: 'detached' });
      await inCard(view, 'Add banner').waitFor();
      // From the sheet to the chat: the way back leads to the room.
      await page.goBack();
      await card(view).waitFor({ state: 'detached' });
      await face(view, 'Ada Quill').tap();
      await inCard(view, 'Message').tap();
      await eventually(() => view.title.innerText(), 'Ada Quill');
    }
  );
});
