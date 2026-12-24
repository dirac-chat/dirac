// New chat and Invite people in the whole app, on the mock backend: whom the
// field finds and when the homeserver is asked, the keys, a chat that is there
// already, what is sent for a new one, and inviting several at once.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { unevenButtons } from './support/unevenButtons.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const FERN = '@fern:example.org';
const GARDEN = '!garden:example.org';
const HARBOR = '!harbor:example.org';
const PAGE = '/home/new-chat/';
const LINK = 'https://matrix.to/#/@robin:example.org';
const KNOWN = ['Ada Quill', 'Dov Ashby', 'Bram Tenfold', 'Edda Finch', 'Cleo Marsh'];

/** The rooms name those in them, as the backend's do. */
const introduce = async (view) => {
  await view.world('change', '!ada:example.org', {
    heroes: [{ userId: ADA, displayName: 'Ada Quill' }],
  });
  await view.world('change', '!dov:example.org', {
    heroes: [{ userId: '@dov:example.org', displayName: 'Dov Ashby' }],
  });
  await view.world('change', GARDEN, {
    heroes: [
      { userId: BRAM, displayName: 'Bram Tenfold' },
      { userId: CLEO, displayName: 'Cleo Marsh' },
    ],
  });
  await view.world('change', '!looms:example.org', {
    heroes: [{ userId: '@edda:example.org', displayName: 'Edda Finch' }],
  });
  await view.world('setDirectory', {
    [BRAM]: 'Bram Tenfold',
    '@brandt:example.org': 'Brandt Oxley',
    '@umbra:example.org': 'Umbra Sol',
  });
};

const field = (view) => view.page.getByRole('combobox');
const option = (view, name) => view.page.getByRole('option', { name: new RegExp(`^${name}`) });
const looker = (view) => view.page.getByRole('option', { name: /^Look for/ });
const card = (view) => view.page.getByRole('form');
/** The list under the field, by its groups: each name with those in it. */
const found = (view) =>
  view.page.getByRole('listbox').evaluate((list) =>
    [...list.querySelectorAll('[role=group]')].map((group) => [
      group.getAttribute('aria-label'),
      ...[...group.querySelectorAll('[role=option]')].map((row) =>
        row.innerText
          .split('\n')
          .filter((line, at) => line.trim() !== '' && (at > 0 || line.length > 2))
          .join(' | ')
      ),
    ])
  );
const names = async (view) =>
  (await found(view)).map(([group, ...rows]) => [group, ...rows.map((row) => row.split(' | ')[0])]);
/** What the homeserver was asked to look for. */
const lookedFor = async (view) =>
  (await view.asked('raw.request'))
    .filter(({ path }) => path.includes('user_directory'))
    .map(({ body }) => body);
const at = (view, path) =>
  eventually(() => decodeURIComponent(new URL(view.page.url()).hash), `#${path}`, 'the address');
const focused = (view, locator, what) =>
  eventually(() => locator.evaluate((one) => one === document.activeElement), true, what);
const even = async (view, what) => assert.deepEqual(await unevenButtons(view.page), [], what);

await mainViewSuite((check) => {
  check('those one knows are found without asking anybody', { at: PAGE }, async (view) => {
    await introduce(view);
    await focused(view, field(view), 'one can type at once');
    await eventually(() => names(view), [['Lately', ...KNOWN]]);
    const [[, first]] = await found(view);
    assert.equal(first, 'Ada Quill | @ada:example.org | Open chat');
    assert.equal(await looker(view).count(), 0);

    await field(view).fill('@BR');
    await eventually(() => names(view), [['People you know', 'Bram Tenfold']]);
    await field(view).fill('marsh');
    await eventually(() => names(view), [['People you know', 'Cleo Marsh']]);
    await field(view).fill('xyz');
    await view.page.getByText('Nobody found', { exact: true }).waitFor();
    await view.button('Clear').click();
    await eventually(() => names(view), [['Lately', ...KNOWN]]);
    await focused(view, field(view), 'and type on after clearing');
    assert.deepEqual(await lookedFor(view), []);
  });

  check(
    'the homeserver is asked on a press, once for the same words',
    { at: PAGE },
    async (view) => {
      const { page } = view;
      await introduce(view);
      await field(view).fill('b');
      assert.equal(await looker(view).count(), 0, 'one letter is too little');
      await field(view).fill('bra');
      await looker(view).getByText('Look for “bra” on example.org').waitFor();
      assert.deepEqual(await lookedFor(view), []);

      await view.world('hold', 'raw.request');
      await looker(view).click();
      await looker(view).click();
      await eventually(async () => (await lookedFor(view)).length, 1);
      await view.world('release', 'raw.request');
      await eventually(
        () => names(view),
        [
          ['People you know', 'Bram Tenfold'],
          ['Others on example.org', 'Brandt Oxley', 'Umbra Sol'],
        ]
      );
      assert.equal(await looker(view).count(), 0, 'nothing left to ask');
      assert.deepEqual(await lookedFor(view), [{ search_term: 'bra', limit: 20 }]);

      // Other words: the answer goes, and one that comes too late never shows.
      await field(view).fill('brand');
      await page.getByText('Nobody found', { exact: true }).waitFor();
      await view.world('hold', 'raw.request');
      await looker(view).click();
      await eventually(async () => (await lookedFor(view)).length, 2);
      await field(view).fill('bram');
      await view.world('release', 'raw.request');
      await page.waitForTimeout(200);
      await eventually(() => names(view), [['People you know', 'Bram Tenfold']]);

      await field(view).fill('nobody');
      await looker(view).click();
      await page.getByText('Nobody found here or on example.org').waitFor();
    }
  );

  check('a homeserver that does not answer can be asked again', { at: PAGE }, async (view) => {
    const { page } = view;
    await introduce(view);
    await view.world('refuse', 'raw.request', 'It is asleep');
    await field(view).fill('brand');
    await looker(view).click();
    await page.getByText('example.org did not answer. It is asleep').waitFor();
    await view.world('allow', 'raw.request');
    await looker(view).click();
    await eventually(() => names(view), [['Others on example.org', 'Brandt Oxley']]);
    assert.equal(await page.getByText('did not answer').count(), 0);
  });

  check('an address or a link names someone, but not oneself', { at: PAGE }, async (view) => {
    await introduce(view);
    await field(view).fill('https://matrix.to/#/@fern:meadow.example');
    await eventually(() => found(view), [['This address', 'fern | @fern:meadow.example']]);
    assert.equal(await looker(view).count(), 0);
    await field(view).fill(BRAM);
    await eventually(() => found(view), [['This address', `Bram Tenfold | ${BRAM}`]]);
    await field(view).fill('@robin:example.org');
    await eventually(() => names(view), [['This address', 'robin']]);
    const own = option(view, '.*robin');
    assert.equal(await own.getAttribute('aria-disabled'), 'true');
    await own.getByText('You', { exact: true }).waitFor();
    await own.click({ force: true });
    await field(view).press('Enter');
    assert.equal(await card(view).count(), 0);
    assert.deepEqual(await lookedFor(view), []);
  });

  check('the keys go through the list and back to the field', { at: PAGE }, async (view) => {
    await introduce(view);
    await eventually(() => names(view), [['Lately', ...KNOWN]]);
    const active = () =>
      view.page.evaluate(() => {
        const id = document.activeElement?.getAttribute('aria-activedescendant');
        const row = id && document.getElementById(id);
        return row ? row.innerText.split('\n').find((line) => line.length > 2) : undefined;
      });
    assert.equal(await active(), undefined);
    await field(view).press('ArrowDown');
    assert.equal(await active(), 'Ada Quill');
    await field(view).press('ArrowUp');
    assert.equal(await active(), undefined);
    await field(view).press('ArrowUp');
    assert.equal(await active(), 'Cleo Marsh');
    await field(view).press('ArrowDown');
    assert.equal(await active(), undefined);

    await field(view).fill('bra');
    await field(view).press('ArrowDown');
    await field(view).press('ArrowDown');
    assert.equal(await active(), 'Look for “bra” on example.org');
    await field(view).press('Escape');
    assert.equal(await field(view).inputValue(), '');
    // Nothing else to pick: Enter asks the homeserver.
    await field(view).fill('oxl');
    await field(view).press('Enter');
    await eventually(() => names(view), [['Others on example.org', 'Brandt Oxley']]);
    await field(view).press('Enter');
    await card(view).getByText('@brandt:example.org').waitFor();
  });

  check('what the homeserver found is said to a screen reader', { at: PAGE }, async (view) => {
    const { page } = view;
    await introduce(view);
    const said = page.getByRole('status');
    await field(view).fill('bra');
    await looker(view).click();
    await said.getByText('2 more on example.org').waitFor({ state: 'attached' });
    await view.world('setDirectory', { [BRAM]: 'Bram Tenfold' });
    await field(view).fill('bram');
    assert.equal(await said.getByText(/on example.org/).count(), 0);
    await looker(view).click();
    await said.getByText('Nobody else on example.org').waitFor({ state: 'attached' });
  });

  check('a chat there is opens, and no second one is made', { at: PAGE }, async (view) => {
    const { page } = view;
    await introduce(view);
    await option(view, '.*Ada Quill').click();
    await at(view, '/home/!ada:example.org');
    await view.sees(view.message('Hello Robin'));

    // Asked for by address, the chat takes the place of the page.
    await page.goBack();
    await at(view, PAGE);
    await page.evaluate((to) => {
      window.location.hash = to;
    }, `${PAGE}?userId=${encodeURIComponent('@dov:example.org')}`);
    await at(view, '/home/!dov:example.org');
    await page.goBack();
    await at(view, PAGE);
    assert.deepEqual(await view.asked('room.create'), []);
  });

  check('a new chat is encrypted, asked for once, and opened', { at: PAGE }, async (view) => {
    const { page } = view;
    await introduce(view);
    await field(view).fill('cleo');
    await field(view).press('Enter');
    await focused(view, card(view), 'the keys are on the card');
    assert.match(await card(view).innerText(), /Cleo Marsh\n+@cleo:example\.org/);
    const encrypt = card(view).getByRole('switch', { name: 'Encrypt the messages' });
    assert.equal(await encrypt.getAttribute('aria-checked'), 'true');
    await card(view).getByText('Cannot be turned off later.').waitFor();
    await even(view, 'on the card');

    // Back to the list, with the words still there.
    await view.button('Someone else').click();
    assert.equal(await field(view).inputValue(), 'cleo');
    await option(view, '.*Cleo Marsh').click();

    await view.world('hold', 'room.create');
    await view.button('Start chat').dblclick();
    await page.keyboard.press('Enter');
    await even(view, 'while it is made');
    await view.world('release', 'room.create');
    await eventually(() => view.title.innerText(), 'Cleo Marsh');
    await view.askedFor('room.create', {
      request: {
        is_direct: true,
        invite: [CLEO],
        visibility: 'private',
        preset: 'trusted_private_chat',
        initial_state: [
          {
            type: 'm.room.encryption',
            state_key: '',
            content: { algorithm: 'm.megolm.v1.aes-sha2' },
          },
        ],
      },
    });
    const wrote = (await view.asked('account.setData')).filter(({ type }) => type === 'm.direct');
    assert.deepEqual(wrote, [], 'the backend marks the chat');
  });

  check(
    'someone asked for by address is picked; unencrypted on request',
    { at: `${PAGE}?userId=${encodeURIComponent(FERN)}` },
    async (view) => {
      await card(view).getByText(FERN).waitFor();
      await card(view).getByRole('switch').click();
      await view.world(
        'fail',
        'room.create',
        { message: 'They are not here' },
        { message: 'Slow down', errcode: 'M_LIMIT_EXCEEDED', retryAfterMs: 130_000 }
      );
      await view.button('Start chat').click();
      await card(view).getByText('They are not here').waitFor();
      await view.button('Start chat').click();
      await card(view).getByText('example.org asks you to wait 2 minutes.').waitFor();
      assert.equal(await card(view).getByRole('switch').getAttribute('aria-checked'), 'false');
      await even(view, 'beside a problem');
      await view.button('Start chat').click();
      await eventually(() => view.title.innerText(), FERN);
      const asked = await view.asked('room.create');
      assert.equal(asked.length, 3);
      assert.deepEqual(asked[2].request.initial_state, []);
    }
  );

  check(
    'while the rooms still load no second chat is made with someone',
    { at: `${PAGE}?userId=${encodeURIComponent(FERN)}` },
    async (view) => {
      const { page } = view;
      const far = '!far:example.org';
      const joinedAsked = async () =>
        (await view.asked('raw.request')).filter(({ path }) => path.endsWith('/joined_rooms'))
          .length;
      await card(view).getByText(FERN).waitFor();
      await view.world('setAccountData', 'm.direct', { [FERN]: ['!gone:example.org', far] });
      await view.world('setComing', [far]);

      // Not known is not "none": nothing is made, and it can be tried again.
      await view.world('refuse', 'raw.request', 'It is asleep');
      await view.button('Start chat').click();
      await card(view).getByText('It is asleep').waitFor();
      await view.world('allow', 'raw.request');
      const before = await joinedAsked();

      await view.world('hold', 'raw.request');
      await view.button('Start chat').click();
      await view.button('Looking for a chat').waitFor();
      await card(view).getByText(FERN).waitFor();
      await even(view, 'while it looks');
      await view.world('release', 'raw.request');
      await eventually(joinedAsked, before + 1, 'asked once');
      await view.world('addRoom', { roomId: far, name: 'Fern', isDirect: true });
      await eventually(() => view.title.innerText(), 'Fern');
      assert.deepEqual(await view.asked('room.create'), []);

      // One that was left is no chat: a new one is made.
      await view.world('setAccountData', 'm.direct', {
        '@moss:example.org': ['!gone:example.org'],
      });
      await page.evaluate((to) => {
        window.location.hash = to;
      }, `${PAGE}?userId=${encodeURIComponent('@moss:example.org')}`);
      await view.button('Start chat').click();
      await eventually(async () => (await view.asked('room.create')).length, 1);
    }
  );

  check('a chat just made is the chat at once', { at: PAGE }, async (view) => {
    const { page } = view;
    const made = async () => (await view.asked('room.create')).length;
    const begin = async () => {
      await page.evaluate((to) => {
        window.location.hash = to;
      }, `${PAGE}?userId=${encodeURIComponent(FERN)}`);
      await view.button('Start chat').click();
      await view.title.waitFor();
      return decodeURIComponent(new URL(page.url()).hash).split('/')[2];
    };
    await view.world('setListLags', true);
    const first = await begin();
    assert.equal(await made(), 1);
    assert.equal(await begin(), first);
    assert.equal(await made(), 1, 'no second one');

    // They refuse it: that is no chat any more.
    await view.world('setMembers', first, [
      { userId: '@robin:example.org', powerLevel: 100 },
      { userId: FERN, membership: 'left' },
    ]);
    const second = await begin();
    assert.notEqual(second, first);
    assert.equal(await made(), 2);

    // Left by oneself, the same.
    await view.world('forget', second);
    await view.world('change', second, { membership: 'left' });
    const third = await begin();
    assert.notEqual(third, second);
    assert.equal(await made(), 3);

    // Once the list has it, the list alone counts.
    const person = async () => {
      const rows = await view.listed();
      return rows.slice(rows.indexOf('PEOPLE'), rows.indexOf('ROOMS')).includes('Third');
    };
    await view.world('change', third, { name: 'Third', isDirect: true, directTargets: [FERN] });
    await eventually(person, true, 'the list has it');
    await view.world('change', third, { isDirect: false, directTargets: [] });
    await eventually(person, false, 'the list has it no more');
    assert.notEqual(await begin(), third);
    assert.equal(await made(), 4);
  });

  check("one's own address is copied as a link", { at: PAGE }, async (view) => {
    await view.page.getByText('@robin:example.org', { exact: true }).waitFor();
    await view.button('Copy link').click();
    await view.button('Copied').waitFor();
    await view.copies(LINK);
    await view.button('Copy link').waitFor();
  });

  check('on a phone Back leads to the list', { at: PAGE, phone: true }, async (view) => {
    await introduce(view);
    await view.sees(option(view, '.*Ada Quill'));
    // The keyboard comes with a tap, not with the page.
    await focused(view, view.page.locator('body'), 'no keyboard by itself');
    await option(view, '.*Cleo Marsh').tap();
    await view.sees(view.button('Start chat'));
    await even(view, 'on a phone');
    const wide = await view.page.evaluate(
      () => document.documentElement.scrollWidth - window.innerWidth
    );
    assert.ok(wide <= 0, 'nothing stands out at the side');
    await view.page.getByTestId('new-chat').getByRole('button', { name: 'Back' }).tap();
    await view.sees(view.row('Harbor Plans'));
  });

  // --- Invite people --------------------------------------------------------

  const box = (view) => view.page.getByRole('dialog', { name: 'Invite people' });
  const invite = (view) => box(view).getByRole('button', { name: /^Invite( \d+ people)?$/ });
  const open = async (view, room = 'Harbor Plans') => {
    await introduce(view);
    await view.actOn(room, 'Invite');
    await box(view).waitFor();
  };

  check('several are invited one after the other', {}, async (view) => {
    await open(view);
    await box(view).getByText('To Harbor Plans', { exact: true }).waitFor();
    await focused(view, field(view), 'one can type at once');
    // Edda is invited already, the others are in the room.
    await eventually(
      async () => (await found(view))[0].slice(1).map((row) => row.split(' | ')[2]),
      ['Joined', 'Joined', 'Joined', 'Invited', 'Joined']
    );
    assert.ok(await invite(view).isDisabled());
    assert.equal(await view.over.getByPlaceholder('Reason (optional)').count(), 0);
    await option(view, '.*Edda Finch').click({ force: true });
    assert.ok(await invite(view).isDisabled(), 'nobody to invite yet');

    await field(view).fill(FERN);
    await field(view).press('Enter');
    assert.equal(await field(view).inputValue(), '');
    await eventually(() => invite(view).innerText(), 'Invite');
    await field(view).fill('@umbra:example.org');
    await field(view).press('Enter');
    await field(view).fill('@moss:example.org');
    await field(view).press('Enter');
    await eventually(() => invite(view).innerText(), 'Invite 3 people');
    await field(view).press('Backspace');
    await eventually(() => invite(view).innerText(), 'Invite 2 people');
    await even(view, 'in the box');

    // Those picked are not lost to a press beside the box.
    await view.page.mouse.click(5, 300);
    await box(view).waitFor();

    await view.over.getByPlaceholder('Reason (optional)').fill('Berth repairs');
    await view.world('fail', 'room.invite', { message: 'They cannot be invited' });
    await invite(view).click();
    await box(view).getByText('fern was not invited. They cannot be invited').waitFor();
    await box(view).getByText('umbra is invited.').waitFor();
    const reason = 'Berth repairs';
    const fern = { roomId: HARBOR, userId: FERN, reason };
    await view.askedFor('room.invite', fern, {
      roomId: HARBOR,
      userId: '@umbra:example.org',
      reason,
    });

    // Only the one that failed is asked for again.
    await eventually(() => invite(view).innerText(), 'Invite');
    await box(view).getByRole('button', { name: 'Remove fern' }).waitFor();
    await invite(view).click();
    await box(view).getByText('fern is invited.').waitFor();
    assert.equal(await box(view).getByText('was not invited').count(), 0);
    await focused(view, field(view), 'ready for someone else');
    assert.deepEqual((await view.asked('room.invite'))[2], fern);
    assert.ok(await invite(view).isDisabled());
    await field(view).fill(FERN);
    await option(view, '.*fern').getByText('Invited', { exact: true }).waitFor();
    await field(view).press('Escape');
    await box(view).getByText('Close', { exact: true }).click();
    await box(view).waitFor({ state: 'detached' });
  });

  check('a limit is waited out, and nobody is asked twice', {}, async (view) => {
    await open(view, 'Garden Club');
    await field(view).fill(FERN);
    await field(view).press('Enter');
    const slower = { message: 'Slow down', errcode: 'M_LIMIT_EXCEEDED', retryAfterMs: 600 };
    await view.world('fail', 'room.invite', slower);
    const started = Date.now();
    await invite(view).click();
    await box(view).getByText('fern is invited.').waitFor();
    assert.ok(Date.now() - started >= 600);
    assert.equal((await view.asked('room.invite')).length, 2);
    assert.equal(await box(view).getByText('Slow down').count(), 0);
  });

  check('who is not invited once the box is closed is told', {}, async (view) => {
    const { page } = view;
    await open(view);
    for (const userId of [FERN, '@umbra:example.org', '@moss:example.org']) {
      await field(view).fill(userId);
      await field(view).press('Enter');
    }
    await view.world('hold', 'room.invite');
    const refusal = { message: 'They cannot be invited' };
    await view.world('fail', 'room.invite', refusal, refusal);
    await invite(view).click();
    await box(view).getByRole('button', { name: 'Cancel' }).click();
    await box(view).waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await view.world('release', 'room.invite');
    const told = page.getByText('fern and umbra were not invited to Harbor Plans.').last();
    await told.waitFor();
    assert.equal((await view.asked('room.invite')).length, 3);

    // From there the two are invited again, and it goes once they are.
    await view.world('fail', 'room.invite', refusal);
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.getByText('fern was not invited to Harbor Plans.').last().waitFor();
    assert.equal((await view.asked('room.invite')).length, 5);
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.getByRole('button', { name: 'Retry' }).waitFor({ state: 'detached' });
    await eventually(async () => (await view.asked('room.invite')).length, 6);
    await page.waitForTimeout(200);
    assert.equal(await page.getByText('not invited').count(), 0);
  });

  const two = { start: { secondAccount: true } };
  check('who is not invited is told with another account open too', two, async (view) => {
    const { page } = view;
    const toAccount = async (name) => {
      const home = page.getByLabel(`${name}: Home`);
      await page.getByTestId('account-home').and(home).click();
      await page.getByTestId('home-tab').and(home).waitFor();
    };
    await open(view);
    await field(view).fill(FERN);
    await field(view).press('Enter');
    await view.world('hold', 'room.invite');
    const refusal = { message: 'They cannot be invited' };
    await view.world('fail', 'room.invite', refusal, refusal);
    await invite(view).click();
    await box(view).getByRole('button', { name: 'Cancel' }).click();
    await box(view).waitFor({ state: 'detached' });
    await page.keyboard.press('Escape');
    await toAccount('Wren Vale');
    await view.world('release', 'room.invite');
    const told = page.getByText('fern was not invited to Harbor Plans.').last();
    await told.waitFor();
    // It says whose it is, but not to the account that asked.
    const whose = page.getByText('@robin:example.org', { exact: true });
    await whose.waitFor();
    await toAccount('Robin Vale');
    await told.waitFor();
    await whose.waitFor({ state: 'detached' });

    // Tried again from the other account, the first one still asks.
    await toAccount('Wren Vale');
    await page.getByRole('button', { name: 'Retry' }).click();
    await eventually(async () => (await view.asked('room.invite')).length, 2);
    await told.waitFor();
    await page.getByRole('button', { name: 'Retry' }).click();
    await page.getByRole('button', { name: 'Retry' }).waitFor({ state: 'detached' });
    const askedBy = () =>
      page.evaluate(() =>
        window.mockBackend
          .calls()
          .filter(({ method }) => method === 'room.invite')
          .map(({ account }) => account)
      );
    await eventually(askedBy, Array(3).fill('@robin:example.org'));
    assert.equal(await page.getByText('not invited').count(), 0);
  });

  check('Escape empties the field, then closes the box', {}, async (view) => {
    const { page } = view;
    await open(view);
    await field(view).fill('mar');
    await page.keyboard.press('Escape');
    assert.equal(await field(view).inputValue(), '');
    await box(view).waitFor();
    await page.keyboard.press('Escape');
    await box(view).waitFor({ state: 'detached' });

    // A written reason is kept once, as nobody meant to throw it away.
    await page.keyboard.press('Escape');
    await view.actOn('Harbor Plans', 'Invite');
    await field(view).fill(FERN);
    await field(view).press('Enter');
    await page.getByPlaceholder('Reason (optional)').fill('Berth repairs');
    await page.keyboard.press('Escape');
    await focused(view, field(view), 'back in the field');
    assert.equal(await page.getByPlaceholder('Reason (optional)').inputValue(), 'Berth repairs');
    await page.keyboard.press('Escape');
    await box(view).waitFor({ state: 'detached' });

    await page.keyboard.press('Escape');
    await view.actOn('Harbor Plans', 'Invite');
    await box(view).waitFor();
    // With nobody picked a press beside it closes it.
    await page.mouse.click(5, 300);
    await box(view).waitFor({ state: 'detached' });
    assert.deepEqual(await view.asked('room.invite'), []);
  });

  check('on a phone the box is a page', { at: `/home/${GARDEN}`, phone: true }, async (view) => {
    const { page } = view;
    await introduce(view);
    await view.sees(view.message('Rain is due tonight'));
    await view.button('More options').tap();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: 'Invite', exact: true }).tap();
    await box(view).waitFor();
    await box(view).getByText('To Garden Club', { exact: true }).waitFor();
    const size = await box(view).boundingBox();
    assert.deepEqual([size.width, size.height].map(Math.round), [390, 780]);
    await field(view).tap();
    await field(view).fill(FERN);
    await option(view, '.*fern').tap();
    await even(view, 'on a phone');
    await invite(view).tap();
    await box(view).getByText('fern is invited.').waitFor();
    await page.goBack();
    await box(view).waitFor({ state: 'detached' });
    await view.sees(view.message('Rain is due tonight'));
  });

  check('people are invited to a space the same way', {}, async (view) => {
    await introduce(view);
    await view.page
      .getByRole('button', { name: /^Makers Guild/ })
      .first()
      .click();
    await view.button('Space options').click();
    await view.choose('Invite');
    await box(view).getByText('To Makers Guild', { exact: true }).waitFor();
    await field(view).fill(FERN);
    await field(view).press('Enter');
    await invite(view).click();
    await view.askedFor('room.invite', { roomId: '!guild:example.org', userId: FERN });
  });
});
