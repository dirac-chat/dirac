// The page that stands where a room one is not in would be, and the box that
// asks for an address: what the homeserver tells of the room, joining it, a
// refusal and another try, the keys, and where addresses and links lead. On
// the page of `main-view-timeline`; no homeserver.
//
// MAIN_VIEW_SHOTS is a directory to leave pictures of every state in.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';

const POND = '!pond:elsewhere.example';
const LAKE = '!lake:elsewhere.example';
const CLUB = '#club:elsewhere.example';
const TOPIC = 'Everything about ponds, see https://ponds.example/ for more';
const TOLD = {
  [POND]: { room_id: POND, name: 'Pond Watchers', topic: TOPIC, num_joined_members: 1234 },
  [LAKE]: { room_id: LAKE, name: 'Lake', num_joined_members: 1 },
  [CLUB]: { room_id: '!club:elsewhere.example', name: 'Club', room_type: 'm.space' },
};
const world = [['setSummaries', TOLD]];
const at = `/home/${POND}/?viaServers=one.example,two.example`;

const shots = process.env.MAIN_VIEW_SHOTS;
const shot = async (view, name) => {
  if (shots) await view.page.screenshot({ path: `${shots}/${name}.png`, animations: 'disabled' });
};

// On a phone what is laid over the page stands beside the place it has in a window.
const choose = (view, name) => view.page.getByRole('button', { name, exact: true }).click();
const card = (view) => view.page.getByTestId('room-card');
const press = (view, name) => card(view).getByRole('button', { name, exact: true }).click();
/** The card's buttons once they are these. */
const offers = (view, ...names) =>
  eventually(() => card(view).getByRole('button').allInnerTexts(), names);
const summariesAsked = async (view) =>
  (await view.asked('raw.request')).filter(({ path }) => path.includes('room_summary'));

await mainViewSuite((check) => {
  check(
    'a room is shown before it is joined, and opens once it is',
    { at, world },
    async (view) => {
      const { page } = view;
      await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
      await card(view).getByText(TOPIC).waitFor();
      await card(view).getByText('1.2K Members').waitFor();
      assert.equal(await page.getByRole('heading', { level: 1 }).innerText(), POND);
      assert.deepEqual(await summariesAsked(view), [
        {
          method: 'GET',
          path: `/_matrix/client/v1/room_summary/${encodeURIComponent(POND)}`,
          query: [
            ['via', 'one.example'],
            ['via', 'two.example'],
          ],
        },
      ]);
      await shot(view, 'join');
      await view.world('hold', 'room.join');
      await press(view, 'Join');
      await offers(view, 'Joining');
      assert.equal(await card(view).getByRole('button').isDisabled(), true);
      await shot(view, 'join-joining');
      await view.world('release', 'room.join');
      await view.askedFor('room.join', { idOrAlias: POND, via: ['one.example', 'two.example'] });
      // It is joined, and comes with the next sync: until then nothing is offered again.
      await page.waitForTimeout(200);
      await offers(view, 'Joining');
      await view.world('addRoom', { roomId: POND, name: 'Pond Watchers' });
      await view.title.getByText('Pond Watchers').waitFor();
      await card(view).waitFor({ state: 'detached' });
    }
  );

  check('a refusal is told, and tried again', { at, world }, async (view) => {
    const { page } = view;
    await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
    await view.world('refuse', 'room.join', 'You are banned from this room');
    await press(view, 'Join');
    await offers(view, 'Retry', 'View Error');
    await shot(view, 'join-refused');
    await press(view, 'View Error');
    await page.getByText('Join Error', { exact: true }).waitFor();
    await page.getByText('You are banned from this room', { exact: true }).waitFor();
    await shot(view, 'join-error');
    await choose(view, 'Cancel');
    await page.getByText('Join Error').waitFor({ state: 'detached' });
    await press(view, 'View Error');
    await page.getByText('Join Error').waitFor();
    await page.keyboard.press('Escape');
    await page.getByText('Join Error').waitFor({ state: 'detached' });
    await view.world('allow', 'room.join');
    await press(view, 'Retry');
    await offers(view, 'Joining');
    assert.equal((await view.asked('room.join')).length, 2);
  });

  check('a refusal is not carried to the next room', { at, world }, async (view) => {
    await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
    await view.world('refuseOnce', 'room.join', 'You are banned from this room');
    await press(view, 'Join');
    await offers(view, 'Retry', 'View Error');
    await view.page.evaluate((next) => {
      window.location.hash = `#/home/${next}/`;
    }, LAKE);
    await card(view).getByRole('heading', { name: 'Lake', exact: true }).waitFor();
    await offers(view, 'Join');
    await card(view).getByText('1 Member', { exact: true }).waitFor();
  });

  const unknown = { at: '/home/%23nowhere%3Aelsewhere.example/' };
  check('a room the homeserver tells nothing of can be tried', unknown, async (view) => {
    await card(view).getByRole('heading', { name: 'nowhere', exact: true }).waitFor();
    await card(view).getByText('#nowhere:elsewhere.example', { exact: true }).waitFor();
    assert.equal(
      await card(view)
        .getByText(/Members?$/)
        .count(),
      0
    );
    await offers(view, 'Join');
    await shot(view, 'join-unknown');
    await view.world('refuse', 'room.join', 'No room has this address');
    await press(view, 'Join');
    await offers(view, 'Retry', 'View Error');
    await view.askedFor('room.join', { idOrAlias: '#nowhere:elsewhere.example', via: [] });
  });

  check('its topic is read in full', { at, world }, async (view) => {
    const { page } = view;
    const topic = card(view).getByText(TOPIC);
    await topic.click();
    const dialog = page.getByRole('dialog', { name: 'Pond Watchers' });
    await dialog.getByRole('link', { name: 'https://ponds.example/' }).waitFor();
    await shot(view, 'join-topic');
    await page.keyboard.press('Escape');
    await dialog.waitFor({ state: 'detached' });
    await topic.focus();
    await page.keyboard.press('Enter');
    await dialog.waitFor();
    await dialog.getByRole('button', { name: 'Close', exact: true }).click();
    await dialog.waitFor({ state: 'detached' });
  });

  check(
    'a room one was removed from gives its place to the page',
    { at: '/home/!ledger:example.org' },
    async (view) => {
      await view.message('The audit is done').waitFor();
      await view.composer.click();
      await view.ready();
      await view.world('change', '!ledger:example.org', { membership: 'left' });
      await offers(view, 'Join');
      // No key meant for the room presses Join.
      await eventually(() => view.page.evaluate(() => document.activeElement?.tagName), 'H1');
      await view.page.keyboard.press('Enter');
      assert.deepEqual(await view.asked('room.join'), []);
    }
  );

  check(
    'a space says that it is one',
    { at: `/${encodeURIComponent(CLUB)}/lobby`, world },
    async (view) => {
      await card(view).getByRole('heading', { name: 'Club', exact: true }).waitFor();
      await card(view).getByText('Space', { exact: true }).waitFor();
      await offers(view, 'Join');
      await shot(view, 'join-space');
    }
  );

  check('on a phone Back leads to the list', { at, world, phone: true }, async (view) => {
    await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
    await shot(view, 'join-phone');
    await view.button('Back').click();
    await view.sees(view.row('Ledger'), 'the list');
  });

  const ask = async (view) => {
    await view.button('Add a room').click();
    await choose(view, 'Join with an address');
    await view.page.getByText('Join with Address').last().waitFor();
  };
  const field = (view) => view.page.getByRole('textbox', { name: 'Address' });

  check('an address, an ID and a link lead to their room', { world }, async (view) => {
    const { page } = view;
    const leads = async (typed, hash) => {
      await ask(view);
      await field(view).fill(typed);
      await field(view).press('Enter');
      await eventually(
        () =>
          page.evaluate(() => decodeURIComponent(window.location.hash).replace(/\/(?=\?|$)/, '')),
        hash,
        typed
      );
      await page.getByText('Join with Address').last().waitFor({ state: 'detached' });
      await card(view).waitFor();
    };
    await leads(`  ${POND} `, `#/home/${POND}`);
    await leads(CLUB, `#/home/${CLUB}`);
    await leads(`https://matrix.to/#/${encodeURIComponent(CLUB)}`, `#/home/${CLUB}`);
    await leads(
      `https://matrix.to/#/${POND}?via=one.example&via=two.example`,
      `#/home/${POND}?viaServers=one.example,two.example`
    );
    await leads(
      `https://matrix.to/#/${POND}/$drop?via=one.example`,
      `#/home/${POND}/$drop?viaServers=one.example`
    );
  });

  check('what is no address is told, and the box stays', { world }, async (view) => {
    const { page } = view;
    await ask(view);
    await eventually(
      () => field(view).evaluate((one) => one === document.activeElement),
      true,
      'the field has the focus'
    );
    await shot(view, 'address');
    await choose(view, 'Open');
    assert.equal(await page.getByText('Invalid Address').count(), 0, 'the browser asks for one');
    for (const typed of [
      'ponds',
      '@ada:example.org',
      '#ponds',
      'https://ponds.example/',
      'https://matrix.to/#/@ada:example.org',
    ]) {
      await field(view).fill(typed);
      await choose(view, 'Open');
      await page.getByText('Invalid Address').waitFor();
    }
    await shot(view, 'address-invalid');
    assert.equal(await page.evaluate(() => window.location.hash), '#/home/');
    await page.getByRole('button', { name: 'Close', exact: true }).click();
    await page.getByText('Join with Address').last().waitFor({ state: 'detached' });
  });

  check('on a phone the box is a page', { world, phone: true }, async (view) => {
    await ask(view);
    await shot(view, 'address-phone');
    await view.page.goBack();
    await view.page.getByText('Join with Address').last().waitFor({ state: 'detached' });
    await ask(view);
    await field(view).fill(POND);
    await choose(view, 'Open');
    await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
  });

  if (shots) {
    check('pictures in the dark', { at, world, screen: { colorScheme: 'dark' } }, async (view) => {
      await card(view).getByRole('heading', { name: 'Pond Watchers' }).waitFor();
      await shot(view, 'join-dark');
      await ask(view);
      await shot(view, 'address-dark');
    });
  }
});
