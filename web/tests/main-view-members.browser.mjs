// The member list of the whole app, on the mock backend: who is in a room and
// in which group, finding, filtering and sorting them, who is there, a
// member's profile and removal, and where the list stands in a narrow window.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { mediaServer, mxc, picture } from './support/mediaFiles.mjs';
import { fingerOn, inChromium, touchesIn } from './support/touch.mjs';
import { settled } from './support/pressAsItComes.mjs';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const CLEO = '@cleo:example.org';
const DOV = '@dov:example.org';
const FERN = '@fern:example.org';
const EDDA = '@edda:example.org';
const ROBIN = '@robin:example.org';
const HARBOR = '!harbor:example.org';
const ATTIC = '!attic:example.org';
const at = `/home/${HARBOR}`;
const PIER = 'See you at the pier';
const STAFF = ['Admin — 1', 'Ada Quill', 'Moderator — 1', 'Robin Vale'];
const MEMBERSHIPS = ['Joined', 'Invited', 'Asked to join', 'Left', 'Kicked', 'Banned'];
const REST = ['Member — 3', 'Bram Tenfold', 'Cleo Marsh', 'Dov Ashby'];

/** Waits until the list beside the messages reads exactly this. */
const reads = (view, lines, what = 'the member list') =>
  eventually(() => view.beside(), lines, what);

const members = (view) => view.page.getByTestId('members-drawer');

/** Somebody's row in the list. */
const row = (view, name) => members(view).getByRole('button', { name, exact: true });

/** Takes the pointer off the list: it regroups nobody under it. */
const away = (view) => view.page.mouse.move(700, 5);

await mainViewSuite((check) => {
  check('members stand under their roles, and follow what changes', { at }, async (view) => {
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);

    // One joins, one leaves, one gets a new name, one a new role.
    await view.world('setMembers', HARBOR, [
      { userId: ROBIN, powerLevel: 50 },
      { userId: ADA, powerLevel: 100 },
      { userId: BRAM, powerLevel: 50 },
      { userId: CLEO, displayName: 'Marsh' },
      { userId: DOV, membership: 'left' },
      { userId: EDDA },
    ]);
    await reads(view, [
      '5 Members',
      'Joined',
      'A to Z',
      'Admin — 1',
      'Ada Quill',
      'Moderator — 2',
      'Bram Tenfold',
      'Robin Vale',
      'Member — 2',
      'Edda Finch',
      'Marsh',
    ]);
  });

  check('nobody is said to be missing before the members are known', {}, async (view) => {
    const { page } = view;
    await view.world('interruptMembers', HARBOR);
    await view.openRoom('Harbor Plans');
    await view.message(PIER).waitFor();
    // Whatever is said of an empty list has had the time to.
    await page.waitForTimeout(300);
    await reads(view, ['5 Members', 'Joined', 'A to Z']);
    await view.world('resumeMembers', HARBOR);
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    // Asked for again, and sent in another order, they stay as they are.
    const rows = await members(view).locator('[data-user-id]').elementHandles();
    await view.world('interruptMembers', HARBOR);
    await view.world('change', HARBOR, {}, { membersLoaded: false });
    await page.waitForTimeout(300);
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST], 'while they load');
    await view.world('resumeMembers', HARBOR);
    await view.world('resendMembers', HARBOR);
    await view.world('change', HARBOR, {}, { membersLoaded: true });
    await page.waitForTimeout(300);
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST], 'once they are back');
    const stayed = await Promise.all(rows.map((one) => one.evaluate((had) => had.isConnected)));
    assert.deepEqual(stayed, [true, true, true, true, true], 'the same rows');
    await view.button('Filter: Joined').click();
    await view.choose('Banned');
    await page.getByText('No "Banned" Members').waitFor();
  });

  check('a member is found by a part of their name', { at }, async (view) => {
    const { page } = view;
    await view.button('Find a member').click();
    // It is ready to be typed into.
    await page.getByPlaceholder('Type name...').waitFor();
    await page.keyboard.type('ash');
    await reads(view, ['1 Result', 'Joined', 'A to Z', 'Member — 1', 'Dov Ashby']);
    await page.getByPlaceholder('Type name...').fill('zither');
    await eventually(async () => (await view.beside()).includes('No Results'), true, 'nobody');
    await view.button('No Results').click();
    await reads(view, ['Joined', 'A to Z', ...STAFF, ...REST], 'everyone again');
    await view.button('Show the member count').click();
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
  });

  check(
    'everyone found is listed, however many they are',
    { at: `/home/${ATTIC}` },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      await view.world('crowd', ATTIC, 1200);
      await view.sees(row(view, 'Guest 0001'));
      await view.button('Find a member').click();
      await page.keyboard.type('guest');
      await view.button('1200 Results').waitFor();
      // The name as a whole comes first, wherever it stands in the list.
      await view.world('changeMember', ATTIC, '@guest-1200:example.org', { displayName: 'Guest' });
      const first = members(view).locator('[data-user-id]').first();
      await eventually(() => first.innerText(), 'Guest');
      await members(view).locator('[data-user-id]').last().scrollIntoViewIfNeeded();
      await view.button('1200 Results').waitFor();
    }
  );

  check('the field that finds a member is left with Escape alone', { at }, async (view) => {
    const { page } = view;
    const { keyboard } = page;
    await view.message(PIER).waitFor();
    const all = ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST];
    await reads(view, all);
    const find = view.button('Find a member');
    const hasFocus = (locator) =>
      eventually(() => locator.evaluate((one) => one === document.activeElement), true, 'focus');
    // As opened, with something found, and before it was looked for.
    for (const typed of ['', 'ash', 'bra']) {
      await find.focus();
      await keyboard.press('Enter');
      await hasFocus(page.getByPlaceholder('Type name...'));
      await keyboard.type(typed);
      if (typed === 'ash') await view.button('1 Result').waitFor();
      await keyboard.press('Escape');
      await hasFocus(find);
      await page.waitForTimeout(350);
      await reads(view, all, `everyone, after "${typed}"`);
    }
    assert.deepEqual(await view.asked('room.markRead'), [], 'the room is not read for it');
    // So does its button, which is there while nothing is found.
    await keyboard.press('Enter');
    await keyboard.type('dov');
    await view.button('1 Result').click();
    await hasFocus(page.getByPlaceholder('Type name...'));
    await view.button('Show the member count').click();
    await hasFocus(find);
    await page.waitForTimeout(350);
    await reads(view, all, 'everyone');
  });

  check('the list is narrowed to a membership, and sorted', { at }, async (view) => {
    await view.button('Filter: Joined').click();
    await eventually(() => view.offered(), MEMBERSHIPS);
    await view.choose('Invited');
    await reads(view, ['5 Members', 'Invited', 'A to Z', 'Member — 1', 'Edda Finch']);
    await view.button('Filter: Invited').click();
    await view.choose('Banned');
    await eventually(async () => (await view.beside()).includes('Edda Finch'), false, 'nobody');
    await view.button('Filter: Banned').click();
    await view.choose('Asked to join');
    await view.page.getByText('No "Asked to join" Members').waitFor();
    await view.world('changeMember', HARBOR, FERN, { membership: 'knocked' });
    await reads(view, ['5 Members', 'Asked to join', 'A to Z', 'Member — 1', 'fern']);
    await view.button('Filter: Asked to join').click();
    await view.choose('Joined');

    await view.button('Sort: A to Z').click();
    await eventually(() => view.offered(), ['A to Z', 'Z to A', 'Newest', 'Oldest']);
    await view.choose('Z to A');
    await reads(view, [
      '5 Members',
      'Joined',
      'Z to A',
      ...STAFF,
      'Member — 3',
      'Dov Ashby',
      'Cleo Marsh',
      'Bram Tenfold',
    ]);
  });

  check('who is offline stands apart', { at }, async (view) => {
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    await away(view);
    const there = { [ROBIN]: 'online', [ADA]: 'online', [CLEO]: 'unavailable' };
    await view.world('setPresence', { ...there, [BRAM]: 'offline', [DOV]: 'offline' });
    await reads(view, [
      '5 Members',
      'Joined',
      'A to Z',
      ...STAFF,
      'Member — 1',
      'Cleo Marsh',
      'Offline — 2',
      'Bram Tenfold',
      'Dov Ashby',
    ]);
    await view.world('setPresence', { ...there, [BRAM]: 'online', [DOV]: 'offline' });
    await reads(view, [
      '5 Members',
      'Joined',
      'A to Z',
      ...STAFF,
      'Member — 2',
      'Bram Tenfold',
      'Cleo Marsh',
      'Offline — 1',
      'Dov Ashby',
    ]);
  });

  check('a screen reader hears who is there, and where it is', { at }, async (view) => {
    const { page } = view;
    await view.sees(row(view, 'Cleo Marsh'));
    await view.world('setPresence', { [ROBIN]: 'online', [CLEO]: 'unavailable', [DOV]: 'offline' });
    await view.world('type', HARBOR, [ROBIN]);
    // Said after the name, which stays what it is.
    const told = (name) => row(view, name).getAttribute('aria-description');
    await eventually(() => told('Robin Vale'), 'Online, Typing');
    assert.equal(await told('Cleo Marsh'), 'Away');
    assert.equal(await told('Dov Ashby'), 'Offline');
    assert.equal(await told('Bram Tenfold'), null, 'nothing is known of him');
    await view.world('type', HARBOR, []);
    await eventually(() => told('Robin Vale'), 'Online');
    const heading = (level, name) => page.getByRole('heading', { level, name, exact: true });
    await heading(2, 'Harbor Plans').waitFor();
    await heading(2, '5 Members').waitFor();
    await heading(3, 'Moderator — 1').waitFor();
    await row(view, 'Robin Vale').click();
    const profile = page.getByRole('dialog', { name: 'Robin Vale', exact: true });
    await profile.getByRole('img', { name: 'Online', exact: true }).waitFor();
    await page.keyboard.press('Escape');
    await profile.waitFor({ state: 'detached' });
    await view.button('Repairs before the summer season').click();
    const topic = page.getByRole('dialog', { name: 'Harbor Plans', exact: true });
    await topic.getByRole('heading', { name: 'Harbor Plans' }).waitFor();
    await page.keyboard.press('Escape');
    await topic.waitFor({ state: 'detached' });
  });

  check("a member's profile opens, and removes them", { at }, async (view) => {
    const { page, over } = view;
    await row(view, 'Dov Ashby').click();
    await over.getByText(DOV, { exact: true }).waitFor();
    await over.getByRole('button', { name: 'Message', exact: true }).waitFor();
    await view.choose('More about Dov Ashby');
    await page.getByRole('menuitem', { name: 'Kick…' }).click();
    await over.getByRole('textbox', { name: 'Reason' }).fill('Too loud');
    await page.waitForTimeout(600);
    await view.choose('Kick');
    await view.askedFor('room.kick', { roomId: HARBOR, userId: DOV, reason: 'Too loud' });
    await page.keyboard.press('Escape');
    await over.getByText(DOV, { exact: true }).waitFor({ state: 'detached' });
    const rest = ['Member — 2', 'Bram Tenfold', 'Cleo Marsh'];
    await reads(view, ['4 Members', 'Joined', 'A to Z', ...STAFF, ...rest]);
    await view.button('Filter: Joined').click();
    await view.choose('Kicked');
    await reads(view, ['4 Members', 'Kicked', 'A to Z', 'Member — 1', 'Dov Ashby']);

    // Nobody removes someone who stands above them.
    await view.button('Filter: Kicked').click();
    await view.choose('Joined');
    await view.button('Ada Quill').last().click();
    await over.getByText(ADA, { exact: true }).waitFor();
    await view.choose('More about Ada Quill');
    await page.getByRole('menuitem', { name: 'Permissions' }).waitFor();
    assert.equal(await page.getByRole('menuitem', { name: /Kick|Ban/ }).count(), 0);
  });

  check('who left is loaded where they are shown, and a failure is said', { at }, async (view) => {
    const drawer = members(view);
    const again = drawer.getByRole('button', { name: 'Could not load more. Try again' });
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    assert.deepEqual(await view.asked('room.loadDeparted'), [], 'nobody wants them');
    await view.world('refuse', 'room.loadDeparted');
    await view.button('Filter: Joined').click();
    await view.choose('Left');
    await again.waitFor();
    assert.equal(await drawer.getByText('No "Left" Members').count(), 0, 'it is not known');

    // Those who are known stand there all the same.
    await view.world('changeMember', HARBOR, DOV, { membership: 'left' });
    await row(view, 'Dov Ashby').waitFor();
    await again.waitFor();
    await view.world('allow', 'room.loadDeparted');
    await again.click();
    await again.waitFor({ state: 'detached' });
    await row(view, 'Dov Ashby').waitFor();
    await view.askedFor('room.loadDeparted', { roomId: HARBOR }, { roomId: HARBOR });

    await view.world('changeMember', HARBOR, DOV, { membership: 'joined' });
    await drawer.getByText('No "Left" Members').waitFor();
  });

  check(
    'a profile offers what to do about somebody only once it is known whether they are there',
    {},
    async (view) => {
      const { page } = view;
      const profile = page.getByTestId('user-profile');
      const inRoom = async () => {
        await profile.getByRole('button', { name: /^More about/ }).click();
        await page.getByRole('menuitem', { name: 'Permissions' }).waitFor();
        const items = await page.getByRole('menuitem', { name: /^(Kick|Ban)/ }).allInnerTexts();
        await page.keyboard.press('Escape');
        await page.getByRole('menu').waitFor({ state: 'detached' });
        const invite = await profile.getByRole('button', { name: 'Invite', exact: true }).count();
        return [...(invite ? ['Invite'] : []), ...items];
      };
      const open = async (name, userId) => {
        const face = { name: `Profile of ${name}`, exact: true };
        await view.timeline.getByRole('button', face).first().click();
        await profile.getByRole('button', { name: userId }).waitFor();
      };
      await view.world('interruptMembers', HARBOR);
      await view.world('change', HARBOR, {}, { membersLoaded: false });
      await view.openRoom('Harbor Plans');
      await open('Cleo Marsh', CLEO);
      assert.deepEqual(await inRoom(), [], 'while they are read');
      assert.equal(await profile.getByText(/^Not in/).count(), 0);
      await view.world('resumeMembers', HARBOR);
      await profile.getByText('Role in Harbor Plans', { exact: true }).waitFor();
      assert.deepEqual(await inRoom(), ['Kick…', 'Ban…'], 'she is there');
      await page.keyboard.press('Escape');
      await profile.waitFor({ state: 'detached' });

      // Somebody who wrote and is not among the members that came so far.
      await view.world('push', HARBOR, { id: '$far', sender: FERN, text: 'Hi all' });
      await view.message('Hi all').waitFor();
      await open('fern', FERN);
      assert.deepEqual(await inRoom(), [], 'some are still to come');
      await view.world('change', HARBOR, {}, { membersLoaded: true });
      await profile.getByText('Not in Harbor Plans', { exact: true }).waitFor();
      assert.deepEqual(await inRoom(), ['Invite', 'Ban…'], 'all are known');
      // Read anew, they are not unknown again.
      await view.world('change', HARBOR, {}, { membersLoaded: false });
      await page.waitForTimeout(150);
      assert.deepEqual(await inRoom(), ['Invite', 'Ban…'], 'while they are read again');
    }
  );

  check(
    'a press never does what came in the place of what it was meant for',
    { at },
    async (view) => {
      const { page } = view;
      const profile = page.getByTestId('user-profile');
      const act = (name) => profile.getByRole('button', { name, exact: true });
      const all = ['room.invite', 'room.kick', 'room.ban', 'room.unban'];
      const done = async () => {
        const asked = await Promise.all(all.map((method) => view.asked(method)));
        return Object.fromEntries(
          all.map((method, index) => [method, asked[index].length]).filter(([, times]) => times)
        );
      };
      const place = async (locator) => {
        const { x, y, width, height } = await locator.boundingBox();
        await page.mouse.move(x + width - 8, y + height / 2);
      };
      /**
       * Presses twice, as fast as a hand does. The page stands still as soon as
       * the first press changed the buttons, longer than between two presses
       * that are meant, so it is told of the second long after it was made.
       */
      const twice = async (name) => {
        await act(name).waitFor();
        await page.waitForTimeout(700);
        await place(act(name));
        await profile.evaluate((card, words) => {
          const named = () =>
            [...card.querySelectorAll('button')].some((one) => one.textContent === words);
          const changes = new MutationObserver(() => {
            if (named()) return;
            changes.disconnect();
            const until = performance.now() + 1200;
            while (performance.now() < until);
          });
          changes.observe(card, { subtree: true, childList: true, characterData: true });
        }, name);
        const press = () => Promise.all([page.mouse.down(), page.mouse.up()]);
        const first = press();
        await page.waitForTimeout(180);
        await Promise.all([first, press()]);
        await page.waitForTimeout(200);
      };
      await view.world('changeMember', HARBOR, DOV, { membership: 'left' });
      await view.button('Filter: Joined').click();
      await view.choose('Left');
      await row(view, 'Dov Ashby').click();
      await twice('Invite');
      assert.deepEqual(await done(), { 'room.invite': 1 }, 'invited, and that not taken back');
      await twice('Cancel invite');
      assert.deepEqual(await done(), { 'room.invite': 1, 'room.kick': 1 }, 'and not invited anew');
      // With Enter in the field for the reason as well.
      const reason = profile.getByRole('textbox', { name: 'Reason' });
      await page.waitForTimeout(700);
      await reason.focus();
      await page.keyboard.press('Enter');
      await act('Cancel invite').waitFor();
      await page.waitForTimeout(700);
      assert.deepEqual(await done(), { 'room.invite': 2, 'room.kick': 1 });

      // What a question asks is not answered by the press that opened it.
      await act('More about Dov Ashby').click();
      const ban = page.getByRole('menuitem', { name: 'Ban…' });
      await ban.focus();
      await page.keyboard.press('Enter');
      await profile.getByTestId('profile-question').waitFor();
      await reason.waitFor();
      await page.keyboard.press('Enter');
      await page.waitForTimeout(200);
      assert.deepEqual(await done(), { 'room.invite': 2, 'room.kick': 1 }, 'not banned yet');
      await twice('Ban');
      const banned = { 'room.invite': 2, 'room.kick': 1, 'room.ban': 1 };
      assert.deepEqual(await done(), banned, 'and not unbanned');
      await twice('Unban');
      const before = { ...banned, 'room.unban': 1 };
      assert.deepEqual(await done(), before);

      // They ask to come in just as one is about to do something else.
      await view.world('changeMember', HARBOR, DOV, { membership: 'invited' });
      await act('Cancel invite').waitFor();
      await page.waitForTimeout(700);
      // Pressed by the page itself, in the moment that the other button is there.
      await profile.evaluate((card) => {
        const pressed = new MutationObserver(() => {
          const invite = [...card.querySelectorAll('button')].find(
            (one) => one.textContent === 'Invite'
          );
          if (!invite) return;
          pressed.disconnect();
          invite.click();
          card.setAttribute('data-pressed', '');
        });
        pressed.observe(card, { subtree: true, childList: true, characterData: true });
      });
      await view.world('changeMember', HARBOR, DOV, { membership: 'left' });
      await page.locator('[data-testid="user-profile"][data-pressed]').waitFor();
      await page.waitForTimeout(200);
      assert.deepEqual(await done(), before, 'not invited for it');
      // Meant, it works.
      await page.waitForTimeout(700);
      await act('Invite').focus();
      await page.keyboard.press('Enter');
      await eventually(done, { ...before, 'room.invite': 3 });
      // The keyboard is still in the profile, whose button went.
      await act('Cancel invite').waitFor();
      await eventually(
        () => profile.evaluate((one) => one.contains(document.activeElement)),
        true,
        'the focus'
      );
      await page.keyboard.press('Escape');
      await profile.waitFor({ state: 'detached' });
    }
  );

  check(
    'what was done to somebody is not done again before the list tells of it',
    { at },
    async (view) => {
      const { page } = view;
      const profile = page.getByTestId('user-profile');
      const act = (name) => profile.getByRole('button', { name, exact: true });
      const times = async (method) => (await view.asked(method)).length;
      await view.world('changeMember', HARBOR, DOV, { membership: 'left' });
      await view.button('Filter: Joined').click();
      await view.choose('Left');
      await row(view, 'Dov Ashby').click();
      for (const [name, then, method] of [
        ['Invite', 'Cancel invite', 'room.invite'],
        ['Cancel invite', 'Invite', 'room.kick'],
      ]) {
        await act(name).waitFor();
        await page.waitForTimeout(700);
        await view.world('lateMembers');
        await act(name).click();
        await eventually(() => times(method), 1);
        // Presses that are no double click, long after the answer. With `force`:
        // a person does not wait until the button takes one.
        await page.waitForTimeout(700);
        await act(name).click({ force: true });
        await page.waitForTimeout(700);
        await act(name).click({ force: true });
        assert.equal(await act(name).getAttribute('aria-busy'), 'true', `${name}: under way`);
        assert.equal(await times(method), 1, `${name}: once`);
        await view.world('bringMembers');
        await act(then).waitFor();
        assert.equal(await act(then).getAttribute('aria-busy'), null, `${then}: to be pressed`);
      }
      // One that failed can be tried again at once.
      await page.waitForTimeout(700);
      await view.world('refuseOnce', 'room.invite', 'The homeserver is busy', 'server');
      await act('Invite').click();
      await profile.getByRole('alert').getByText('The homeserver is busy').waitFor();
      await page.waitForTimeout(600);
      await act('Invite').click();
      await act('Cancel invite').waitFor();
      assert.equal(await times('room.invite'), 3);
    }
  );

  check('the keyboard goes from one member to the next', { at }, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    await view.sees(row(view, 'Cleo Marsh'));
    const focused = () =>
      page.evaluate(() => document.activeElement?.textContent || document.activeElement?.tagName);
    const isAt = (name) => eventually(focused, name, 'the focus');
    await row(view, 'Bram Tenfold').focus();
    await keyboard.press('Tab');
    await isAt('Cleo Marsh');
    // Closed as it was opened, it leads back to its row.
    await keyboard.press('Enter');
    await over.getByText(CLEO, { exact: true }).waitFor();
    await keyboard.press('Escape');
    await isAt('Cleo Marsh');
    // Banned, her row is gone: the one after her has its place.
    await keyboard.press('Enter');
    await over.getByRole('button', { name: 'More about Cleo Marsh' }).press('Enter');
    // No person gets there without another key: two of one key at once are a double press.
    await page.getByRole('menuitem', { name: 'Ban…' }).waitFor();
    await settled(page);
    await page.getByRole('menuitem', { name: 'Ban…' }).press('Enter');
    await over.getByRole('textbox', { name: 'Reason' }).waitFor();
    await page.waitForTimeout(700);
    await keyboard.press('Enter');
    await over.getByRole('button', { name: 'Unban', exact: true }).waitFor();
    assert.deepEqual((await view.asked('room.ban'))[0].userId, CLEO);
    await keyboard.press('Escape');
    await isAt('Dov Ashby');
    // The last of all: the one before.
    await keyboard.press('Enter');
    await over.getByText(DOV, { exact: true }).waitFor();
    await view.world('changeMember', HARBOR, DOV, { membership: 'left' });
    await over.getByRole('button', { name: 'Invite', exact: true }).waitFor();
    await keyboard.press('Escape');
    await isAt('Bram Tenfold');
  });

  check('a new picture takes the place of the one before once it is here', { at }, async (view) => {
    const { page } = view;
    const server = await mediaServer(page);
    server.has('first', picture(96, 96));
    server.has('second', picture(96, 96, [200, 40, 40]));
    const release = server.holds('second');
    await view.sees(row(view, 'Cleo Marsh'));
    await view.world('changeMember', HARBOR, CLEO, { avatarUrl: mxc('first') });
    await view.world('change', HARBOR, { avatarUrl: mxc('first') });
    const inHeader = page.locator('header').filter({ has: view.title }).locator('img').first();
    const pictures = { 'the member': row(view, 'Cleo Marsh').locator('img'), 'the room': inHeader };
    for (const one of Object.values(pictures)) await one.waitFor();
    const before = {};
    for (const [whose, one] of Object.entries(pictures)) {
      before[whose] = await one.getAttribute('src');
    }
    await view.world('changeMember', HARBOR, CLEO, { avatarUrl: mxc('second') });
    await view.world('change', HARBOR, { avatarUrl: mxc('second') });
    await eventually(() => server.asked.some((name) => name.startsWith('second')), true, 'asked');
    await page.waitForTimeout(100);
    for (const [whose, one] of Object.entries(pictures)) {
      assert.equal(await one.count(), 1, `${whose} still has a picture`);
      assert.equal(await one.getAttribute('src'), before[whose], whose);
    }
    release();
    for (const [whose, one] of Object.entries(pictures)) {
      await eventually(async () => (await one.getAttribute('src')) !== before[whose], true, whose);
    }
    // Taken away, it is gone; and nobody else ever has it.
    await view.world('changeMember', HARBOR, CLEO, { avatarUrl: undefined });
    await pictures['the member'].waitFor({ state: 'detached' });
    await view.openRoom('Trail Notes');
    await view.message('Trail note 260').waitFor();
    assert.equal(await inHeader.count(), 0);
  });

  check('namesakes and long names keep their places', { at }, async (view) => {
    const { page } = view;
    await view.sees(row(view, 'Cleo Marsh'));
    const long = `Baroness ${'Wintergreen'.repeat(12)}`;
    await view.world('changeMember', HARBOR, BRAM, { displayName: long });
    for (const id of ['sam-1', 'sam-2', 'sam-3']) {
      await view.world('changeMember', HARBOR, `@${id}:example.org`, { displayName: 'Sam' });
    }
    await view.sees(row(view, 'Sam').nth(2));
    const drawer = await members(view).boundingBox();
    const box = await row(view, long).boundingBox();
    assert.ok(box.height <= 40 && box.x + box.width <= drawer.x + drawer.width, 'cut off');
    const ids = () =>
      members(view)
        .locator('[data-user-id]')
        .evaluateAll((all) =>
          all
            .map((one) => ({ id: one.dataset.userId, top: one.getBoundingClientRect().top }))
            .sort((a, b) => a.top - b.top)
            .map(({ id }) => id)
        );
    let order = 'A to Z';
    for (const next of ['A to Z', 'Z to A', 'Newest', 'Oldest']) {
      if (next !== order) {
        await view.button(`Sort: ${order}`).click();
        await view.choose(next);
        await view.button(`Sort: ${next}`).waitFor();
        order = next;
      }
      const before = await ids();
      await view.world('resendMembers', HARBOR);
      await page.waitForTimeout(150);
      assert.deepEqual(await ids(), before, `${next}, sent again`);
    }
  });

  check(
    'who has no power over others changes nothing about them',
    { at: '/home/!notices:example.org' },
    async (view) => {
      const { page } = view;
      await row(view, 'Ada Quill').click();
      const profile = page.getByRole('dialog', { name: 'Ada Quill', exact: true });
      await profile.getByRole('button', { name: 'Message', exact: true }).waitFor();
      // The role is shown, and cannot be given.
      await profile.getByText('Admin', { exact: true }).waitFor();
      assert.equal(await profile.getByRole('button', { name: /^(Role|Invite)/ }).count(), 0);
      await profile.getByRole('button', { name: 'More about Ada Quill' }).click();
      await page.getByRole('menuitem', { name: 'Permissions' }).waitFor();
      assert.equal(await page.getByRole('menuitem', { name: /^(Kick|Ban)/ }).count(), 0);
    }
  );

  check('a change of presence moves nobody one points at', { at }, async (view) => {
    const there = { [ROBIN]: 'online', [ADA]: 'online', [CLEO]: 'online', [DOV]: 'offline' };
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    await away(view);
    await view.world('setPresence', { ...there, [BRAM]: 'online' });
    const offline = ['Offline — 1', 'Dov Ashby'];
    const all = ['5 Members', 'Joined', 'A to Z', ...STAFF];
    const before = [...all, 'Member — 2', 'Bram Tenfold', 'Cleo Marsh', ...offline];
    await reads(view, before);
    await view.pointAt(row(view, 'Cleo Marsh'));
    await view.world('setPresence', { ...there, [BRAM]: 'offline' });
    // It shows at once on the row, which stays.
    await eventually(() => row(view, 'Bram Tenfold').getAttribute('aria-description'), 'Offline');
    await view.page.waitForTimeout(1300);
    assert.deepEqual(await view.beside(), before, 'under the pointer');
    await away(view);
    const after = ['Member — 1', 'Cleo Marsh', 'Offline — 2', 'Bram Tenfold', 'Dov Ashby'];
    await reads(view, [...all, ...after], 'once it is let go');
  });

  check(
    'without presence nobody is said to be offline, and nothing is asked',
    { at, settings: { showPresence: false } },
    async (view) => {
      await view.world('setPresence', { [ROBIN]: 'online', [DOV]: 'offline' });
      await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
      await view.page.waitForTimeout(500);
      await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
      assert.equal(await row(view, 'Dov Ashby').getAttribute('aria-description'), null);
    }
  );

  check('nobody is asked about first while the list shows nobody', { at }, async (view) => {
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    const asked = async () => (await view.world('presenceAsked')).sort();
    const all = [ADA, BRAM, CLEO, DOV, ROBIN];
    await eventually(asked, all, 'those in view');
    await view.button('Filter: Joined').click();
    await view.choose('Banned');
    await view.page.getByText('No "Banned" Members').waitFor();
    await eventually(asked, [], 'nobody is in view');
    await view.button('Filter: Banned').click();
    await view.choose('Joined');
    await eventually(asked, all, 'and they are again');
  });

  check(
    'a member is found by their ID too, the closest first, in what is shown',
    { at },
    async (view) => {
      const { page } = view;
      const field = page.getByPlaceholder('Type name...');
      await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
      await view.world('changeMember', HARBOR, '@quay:example.org', { displayName: 'Ivy' });
      await view.world('changeMember', HARBOR, '@x-1:example.org', { displayName: 'Ivyleaf' });
      await view.world('changeMember', HARBOR, '@x-2:example.org', { displayName: 'Arivya' });
      await view.button('Find a member').click();
      // The name in their ID, though they go by another.
      await field.fill('QUAY');
      await reads(view, ['1 Result', 'Joined', 'A to Z', 'Member — 1', 'Ivy']);
      // The homeserver counts once an ID is meant.
      await field.fill('example');
      await eventually(async () => (await view.beside()).includes('No Results'), true, 'no server');
      await field.fill('@x-');
      await reads(view, ['2 Results', 'Joined', 'A to Z', 'Member — 2', 'Arivya', 'Ivyleaf']);
      // The whole name, then how one begins, then the rest.
      await field.fill('ivy');
      const found = ['Member — 3', 'Ivy', 'Ivyleaf', 'Arivya'];
      await reads(view, ['3 Results', 'Joined', 'A to Z', ...found]);
      // Among those invited there is none.
      await view.button('Filter: Joined').click();
      await view.choose('Invited');
      await reads(view, ['No Results', 'Invited', 'A to Z']);
      assert.equal(await field.inputValue(), 'ivy');
      await field.fill('edda');
      await reads(view, ['1 Result', 'Invited', 'A to Z', 'Member — 1', 'Edda Finch']);
    }
  );

  check('a last name is found as a word, and a name without its spaces', { at }, async (view) => {
    const field = view.page.getByPlaceholder('Type name...');
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    await view.world('changeMember', HARBOR, '@x-1:example.org', { displayName: 'Marshall' });
    await view.world('changeMember', HARBOR, '@x-2:example.org', { displayName: 'Ina Cleomarsh' });
    await view.button('Find a member').click();
    await field.fill('marsh');
    const found = ['Member — 3', 'Cleo Marsh', 'Marshall', 'Ina Cleomarsh'];
    await reads(view, ['3 Results', 'Joined', 'A to Z', ...found]);
    // Whose name has the words with a space between them comes after the others.
    await field.fill('cleomarsh');
    const without = ['Member — 2', 'Ina Cleomarsh', 'Cleo Marsh'];
    await reads(view, ['2 Results', 'Joined', 'A to Z', ...without]);
    await field.fill('cleo mar sh');
    await reads(view, [
      '2 Results',
      'Joined',
      'A to Z',
      'Member — 2',
      'Cleo Marsh',
      'Ina Cleomarsh',
    ]);
  });

  check('namesakes are told apart by a screen reader as well', { at }, async (view) => {
    const sam = { displayName: 'Sam', nameAmbiguous: true };
    await view.world('changeMember', HARBOR, '@sam-1:example.org', sam);
    await view.world('changeMember', HARBOR, '@sam-2:example.org', sam);
    await row(view, 'Sam (@sam-1:example.org)').waitFor();
    await row(view, 'Sam (@sam-2:example.org)').waitFor();
    assert.equal(await row(view, 'Sam').count(), 0);
    assert.equal(await row(view, 'Cleo Marsh').count(), 1, 'a name of its own is enough');
  });

  check(
    'a finger on the list holds it until a moment after it was lifted',
    { at, screen: { hasTouch: true } },
    async (view) => {
      const { page } = view;
      const there = { [ROBIN]: 'online', [ADA]: 'online', [CLEO]: 'online', [DOV]: 'offline' };
      const top = ['5 Members', 'Joined', 'A to Z', ...STAFF];
      await reads(view, [...top, ...REST]);
      await view.world('setPresence', { ...there, [BRAM]: 'online' });
      const offline = ['Offline — 1', 'Dov Ashby'];
      const before = [...top, 'Member — 2', 'Bram Tenfold', 'Cleo Marsh', ...offline];
      await reads(view, before);
      const touch = await fingerOn(page);
      const { x, y } = await view.atRest(row(view, 'Cleo Marsh'));
      await touch('touchStart', [x + 40, y + 20]);
      await view.world('setPresence', { ...there, [BRAM]: 'offline' });
      await eventually(() => row(view, 'Bram Tenfold').getAttribute('aria-description'), 'Offline');
      await page.waitForTimeout(150);
      assert.deepEqual(await view.beside(), before, 'under the finger');
      await touch('touchEnd');
      if (inChromium(page)) {
        await view.over.getByText(CLEO, { exact: true }).waitFor();
        await page.keyboard.press('Escape');
      } else assert.deepEqual(await view.beside(), before, 'just lifted');
      const after = ['Member — 1', 'Cleo Marsh', 'Offline — 2', 'Bram Tenfold', 'Dov Ashby'];
      await reads(view, [...top, ...after], 'once it is let go');
    }
  );

  check(
    'a finger whose end the browser never reported holds the list until the next touch',
    { at, screen: { hasTouch: true } },
    async (view) => {
      const { page } = view;
      const there = { [ROBIN]: 'online', [ADA]: 'online', [CLEO]: 'online', [DOV]: 'offline' };
      const top = ['5 Members', 'Joined', 'A to Z', ...STAFF];
      await reads(view, [...top, ...REST]);
      await view.world('setPresence', { ...there, [BRAM]: 'online' });
      const offline = ['Offline — 1', 'Dov Ashby'];
      const before = [...top, 'Member — 2', 'Bram Tenfold', 'Cleo Marsh', ...offline];
      await reads(view, before);
      await touchesIn(page);
      // One finger alone, which comes down on `target`.
      const comesDown = (target, id) =>
        target.evaluate((element, finger) => {
          const { x, y } = element.getBoundingClientRect();
          const touches = window.touchList([
            window.makeTouch({ target: element, x: x + 4, y: y + 4, id: finger }),
          ]);
          element.dispatchEvent(
            new TouchEvent('touchstart', {
              bubbles: true,
              composed: true,
              touches,
              targetTouches: touches,
              changedTouches: touches,
            })
          );
        }, id);
      await comesDown(row(view, 'Cleo Marsh'), 1);
      await view.world('setPresence', { ...there, [BRAM]: 'offline' });
      await eventually(() => row(view, 'Bram Tenfold').getAttribute('aria-description'), 'Offline');
      await page.waitForTimeout(1200);
      assert.deepEqual(await view.beside(), before, 'as if it were still down');
      await comesDown(page.locator('body'), 2);
      const after = ['Member — 1', 'Cleo Marsh', 'Offline — 2', 'Bram Tenfold', 'Dov Ashby'];
      await reads(view, [...top, ...after], 'after the next touch');
    }
  );

  check(
    'a finger need not hit the small button that finds a member exactly',
    { at, chromium: 'a coarse pointer', screen: { hasTouch: true, isMobile: true } },
    async (view) => {
      const find = view.button('Find a member');
      await view.sees(find);
      const above = await find.evaluate((one) => {
        const { left, top, width } = one.getBoundingClientRect();
        return one.contains(document.elementFromPoint(left + width / 2, top - 7));
      });
      assert.ok(above, 'a little above it');
    }
  );

  check(
    'the name field left with Escape leaves the list as it is scrolled',
    { at: `/home/${ATTIC}` },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      await view.world('crowd', ATTIC, 300);
      await view.sees(row(view, 'Guest 0003'));
      const { x, y } = await view.atRest(row(view, 'Guest 0003'));
      await view.button('Find a member').click();
      await page.mouse.move(x + 20, y + 10);
      await page.mouse.wheel(0, 4000);
      await view.sees(row(view, 'Guest 0103'));
      const there = await view.atRest(row(view, 'Guest 0103'));
      await page.keyboard.press('Escape');
      const find = view.button('Find a member');
      await eventually(() => find.evaluate((one) => one === document.activeElement), true, 'focus');
      const { y: now } = await view.atRest(row(view, 'Guest 0103'));
      // The count is a little lower than the field was.
      assert.ok(Math.abs(now - there.y) < 10, `${there.y} to ${now}`);
    }
  );

  check('the order lasts, the filter and a search do not', { at }, async (view) => {
    const { page } = view;
    await view.button('Sort: A to Z').click();
    await view.choose('Z to A');
    await view.button('Filter: Joined').click();
    await view.choose('Banned');
    await view.button('Find a member').click();
    await page.keyboard.type('ash');
    await view.button('No Results').waitFor();
    await view.openRoom('Attic');
    await view.message('Boxes are upstairs').waitFor();
    await view.button('Find a member').waitFor();
    await view.button('Filter: Joined').waitFor();
    await view.button('Sort: Z to A').waitFor();
    await page.reload();
    await view.button('Sort: Z to A').waitFor();
    await view.button('Filter: Joined').waitFor();
  });

  check('the two menus are worked with keys, and say what is chosen', { at }, async (view) => {
    const { page, over } = view;
    const { keyboard } = page;
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    for (const [opener, chosen, second] of [
      ['Filter: Joined', 'Joined', 'Invited'],
      ['Sort: A to Z', 'A to Z', 'Z to A'],
    ]) {
      const button = view.button(opener);
      await button.focus();
      await keyboard.press('Enter');
      const item = over.getByRole('button', { name: chosen, exact: true });
      await item.waitFor();
      assert.equal(await button.getAttribute('aria-expanded'), 'true');
      assert.deepEqual(
        await over
          .locator('[aria-pressed="true"]')
          .evaluateAll((all) => all.map((one) => one.textContent)),
        [chosen]
      );
      await keyboard.press('ArrowDown');
      await eventually(focused, chosen);
      await keyboard.press('ArrowDown');
      await eventually(focused, second);
      // Escape leaves it as it was, and the room unread.
      await keyboard.press('Escape');
      await item.waitFor({ state: 'detached' });
      await eventually(() => button.evaluate((one) => one === document.activeElement), true);
    }
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    assert.deepEqual(await view.asked('room.markRead'), []);
  });

  check('large numbers are short', { at: `/home/${ATTIC}` }, async (view) => {
    const { page } = view;
    await view.message('Boxes are upstairs').waitFor();
    const { length } = await members(view).locator('[data-user-id]').all();
    await view.world('crowd', ATTIC, 1200 - length);
    const count = members(view).getByRole('heading', { name: '1.2K Members', exact: true });
    await eventually(() => count.getAttribute('title'), '1200 Members', 'beside the room');
    await page.setViewportSize({ width: 900, height: 800 });
    await view.button('Members').click();
    const title = members(view).getByRole('heading', { name: '1.2K Members', exact: true });
    await eventually(() => title.getAttribute('title'), '1200 Members', 'in full on pointing');
  });

  check(
    'over the room a long list is scrolled to its very end',
    { at: `/home/${ATTIC}`, screen: { viewport: { width: 900, height: 800 } } },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      await view.world('crowd', ATTIC, 60);
      await view.button('Members').click();
      const { x, y } = await view.atRest(row(view, 'Guest 0003'));
      await page.mouse.move(x + 20, y + 10);
      await page.mouse.wheel(0, 20_000);
      await view.sees(row(view, 'Guest 0060'));
      await view.atRest(row(view, 'Guest 0060'));
      // All of it, down to its lower edge.
      const whole = await row(view, 'Guest 0060').evaluate((one) => {
        const { left, bottom } = one.getBoundingClientRect();
        return one.contains(document.elementFromPoint(left + 60, bottom - 2));
      });
      assert.ok(whole, 'nothing of the last row is cut off');
    }
  );

  check('somebody alone in a room is one member', { at }, async (view) => {
    const { page } = view;
    const title = members(view).getByRole('heading', { level: 2 });
    await eventually(() => title.innerText(), '5 Members');
    await view.world('setMembers', HARBOR, [{ userId: ROBIN, powerLevel: 100 }]);
    await eventually(() => title.innerText(), '1 Member');
    await page.setViewportSize({ width: 900, height: 800 });
    await view.button('Members').click();
    await eventually(() => title.innerText(), '1 Member');
    assert.equal(await title.getAttribute('title'), '1 Member');
  });

  check('a row is marked while its profile is open', { at }, async (view) => {
    const { page } = view;
    const marked = () =>
      members(view)
        .locator('[data-user-id][aria-pressed="true"]')
        .evaluateAll((all) => all.map((one) => one.textContent));
    await row(view, 'Cleo Marsh').click();
    await eventually(marked, ['Cleo Marsh']);
    // It stays hers wherever her row goes.
    await view.world('changeMember', HARBOR, CLEO, { displayName: 'Zoe', powerLevel: 50 });
    await eventually(marked, ['Zoe']);
    await page.keyboard.press('Escape');
    await eventually(marked, []);
  });

  check(
    'over the room the name field stands ready, and Escape or another room closes the list',
    { screen: { viewport: { width: 900, height: 800 } } },
    async (view) => {
      const { page } = view;
      await view.openRoom('Harbor Plans');
      await view.message(PIER).waitFor();
      await view.openRoom('Attic');
      await view.message('Boxes are upstairs').waitFor();
      const button = view.button('Members');
      const open = async () => {
        await button.focus();
        await page.keyboard.press('Enter');
        await members(view).getByPlaceholder('Type name...').waitFor();
      };
      await open();
      const { y } = await members(view).getByPlaceholder('Type name...').boundingBox();
      const filter = await view.button('Filter: Joined').boundingBox();
      assert.ok(filter.y < y, 'the filter stands above the field');
      assert.equal(await view.button('Find a member').count(), 0);
      await page.keyboard.press('Escape');
      await members(view).waitFor({ state: 'detached' });
      await eventually(() => button.evaluate((one) => one === document.activeElement), true);
      assert.deepEqual(await view.asked('room.markRead'), [], 'the room is not read for it');

      await open();
      await page.goBack();
      await view.message(PIER).waitFor();
      await members(view).waitFor({ state: 'detached' });
    }
  );

  check(
    'on a phone the list and a profile are left with Back',
    { at, phone: true },
    async (view) => {
      const { page } = view;
      await view.message(PIER).waitFor();
      await view.button('Members').tap();
      await row(view, 'Dov Ashby').tap();
      const profile = page.getByTestId('user-profile');
      await profile.getByText(DOV, { exact: true }).waitFor();
      await page.goBack();
      await profile.waitFor({ state: 'detached' });
      await view.sees(row(view, 'Dov Ashby'));
      await page.goBack();
      await members(view).waitFor({ state: 'detached' });
      await view.sees(view.message(PIER));
    }
  );

  check('the list is put away and stays away', { at }, async (view) => {
    const { page } = view;
    const members = view.button('Members');
    await eventually(() => members.getAttribute('aria-pressed'), 'true');
    await reads(view, ['5 Members', 'Joined', 'A to Z', ...STAFF, ...REST]);
    await members.click();
    await page.getByText('5 Members').waitFor({ state: 'detached' });
    assert.equal(await members.getAttribute('aria-pressed'), 'false');
    await view.openRoom('Ledger 4 unread messages, 1 mention');
    await view.message('The audit is done').waitFor();
    assert.equal(await page.getByText('4 Members').count(), 0, 'in the next room too');
    await members.focus();
    await page.keyboard.press('Enter');
    await page.getByText('4 Members').waitFor();
  });

  check(
    'in a narrow window the list lies over the room',
    { at, screen: { viewport: { width: 900, height: 800 } } },
    async (view) => {
      const { page } = view;
      await view.message('See you at the pier').waitFor();
      assert.equal(await page.getByText('5 Members').count(), 0);
      await view.button('Members').click();
      await view.sees(page.getByText('5 Members'));
      await view.sees(view.button('Dov Ashby'));
      await view.button('Close members').click();
      await page.getByText('5 Members').waitFor({ state: 'detached' });
      await view.sees(view.message('See you at the pier'));
    }
  );

  check(
    'whoever comes, goes or changes above moves nobody under the pointer',
    { at: `/home/${ATTIC}` },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      await view.world('crowd', ATTIC, 300);
      await view.sees(row(view, 'Guest 0003'));
      const change = (userId, fields) =>
        view.world('changeMember', ATTIC, `@${userId}:example.org`, fields);
      /** Changes others by turns, and looks each time who is under the pointer. */
      const stays = async (name, changes) => {
        const { x, y } = await view.atRest(row(view, name));
        await page.mouse.move(x + 20, y + 10);
        for (const [what, userId, fields] of changes) {
          await change(userId, fields);
          // Drawn, and measured anew.
          await page.waitForTimeout(150);
          const there = await row(view, name).boundingBox();
          assert.ok(Math.abs(there.y - y) < 1, `${name} after ${what}: ${y} to ${there.y}`);
        }
      };
      await stays('Guest 0003', [
        ['a join above', 'aaa', { displayName: 'Aaa' }],
        ['a role above', 'guest-0002', { powerLevel: 50 }],
        ['a new name above', 'guest-0200', { displayName: 'Abe' }],
        ['a leave above', 'aaa', { membership: 'left' }],
        ['a join below', 'zoe', { displayName: 'Zoe' }],
      ]);
      await page.mouse.wheel(0, 4000);
      await stays('Guest 0103', [
        ['a join above', 'aaa', { membership: 'joined' }],
        ['two leaves above', 'guest-0010', { membership: 'left' }],
        ['a ban above', 'guest-0011', { membership: 'banned' }],
        ['the next above', 'guest-0102', { membership: 'left' }],
        ['a new name from below to above', 'guest-0110', { displayName: 'Ada' }],
      ]);
      // The one pressed is the one whose profile opens.
      await row(view, 'Guest 0103').click();
      await view.over.getByText('@guest-0103:example.org', { exact: true }).waitFor();
      await page.keyboard.press('Escape');

      // Read without the pointer over it, it stays as it is scrolled too.
      await away(view);
      const { y } = await view.atRest(row(view, 'Guest 0104'));
      await change('guest-0020', { membership: 'left' });
      await page.waitForTimeout(150);
      assert.ok(Math.abs((await row(view, 'Guest 0104').boundingBox()).y - y) < 1, 'as scrolled');
      // Over the list's own buttons, those stay under the pointer.
      await view.button('Scroll to Top').click();
      const filter = view.button('Filter: Joined');
      const { x, y: top } = await view.atRest(filter);
      await page.mouse.move(x + 20, top + 10);
      await change('aac', { displayName: 'Aac', powerLevel: 100 });
      await view.sees(row(view, 'Aac'));
      await page.waitForTimeout(150);
      assert.ok(Math.abs((await filter.boundingBox()).y - top) < 1, 'the filter');
      await page.mouse.wheel(0, 4000);
      await view.atRest(row(view, 'Guest 0104'));
      await away(view);
      // At its top one sees who joins there.
      await view.button('Scroll to Top').click();
      await away(view);
      await change('aab', { displayName: 'Aab' });
      await view.sees(row(view, 'Aab'));
    }
  );

  check(
    'a long list scrolls, and goes back to its top',
    { at: '/home/!attic:example.org' },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      const crowd = Array.from({ length: 300 }, (_, index) => ({
        userId: `@guest-${index + 1}:example.org`,
        displayName: `Guest ${String(index + 1).padStart(3, '0')}`,
      }));
      await view.world('setMembers', '!attic:example.org', [
        { userId: ROBIN, powerLevel: 50 },
        { userId: ADA, powerLevel: 100 },
        ...crowd,
      ]);
      await page.getByText('302 Members').waitFor();
      await view.sees(page.getByText('Guest 001', { exact: true }));
      // What is scrolled away changes no row: one that does moves all below it,
      // and a scroll in WebKit stops there.
      const height = () =>
        page
          .locator('[data-index]')
          .first()
          .evaluate((one) => one.parentElement.offsetHeight);
      const before = await height();
      const box = await view.button('Guest 001').boundingBox();
      await page.mouse.move(box.x + 20, box.y + 10);
      // Slowly at first: every row above comes to be left out at some time.
      for (let step = 0; step < 12; step += 1) {
        // eslint-disable-next-line no-await-in-loop
        await page.mouse.wheel(0, 80);
        // eslint-disable-next-line no-await-in-loop
        await page.waitForTimeout(50);
      }
      assert.equal(await height(), before, 'as high as before');
      await page.mouse.wheel(0, 20_000);
      await view.sees(page.getByText('Guest 300', { exact: true }));
      assert.equal(await height(), before, 'as high as before');
      await view.button('Scroll to Top').click();
      await view.sees(page.getByText('Guest 001', { exact: true }));
    }
  );

  check(
    'a screen reader is told how long the list is, and where in it somebody stands',
    { at: `/home/${ATTIC}` },
    async (view) => {
      const { page } = view;
      await view.message('Boxes are upstairs').waitFor();
      const { length } = await members(view).locator('[data-user-id]').all();
      await view.world('crowd', ATTIC, 300);
      const place = (name) =>
        members(view)
          .getByRole('listitem')
          .filter({ has: page.getByRole('button', { name, exact: true }) })
          .evaluate((one) => [one.ariaPosInSet, one.ariaSetSize].map(Number));
      const all = length + 300;
      await eventually(() => place('Guest 0003'), [length + 3, all]);
      const { x, y } = await view.atRest(row(view, 'Guest 0003'));
      await page.mouse.move(x + 20, y + 10);
      await page.mouse.wheel(0, 40_000);
      await eventually(() => place('Guest 0300'), [all, all]);
    }
  );
});
