// The rail at the left edge, in the whole app on the mock backend: accounts
// with their spaces and folders, what is unread in them, their menus, and
// what is dragged there.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { CRAFTS, GUILD, KILNS, LOOMS, OFFICE, ROBIN, threeAccounts } from './support/spaceTree.mjs';

const at = '/home/!harbor:example.org';
const TIDES = 'High tide is at noon';

/** Puts these spaces of an account, by default the one shown, in a folder "Fold". */
const folderOf = (content, account = ROBIN) => [
  'setAccountData',
  'in.cinny.spaces',
  { sidebar: [{ id: 'fold', name: 'Fold', content }] },
  null,
  account,
];

/** A button of the rail, by its whole name. */
const tile = (view, name) =>
  view.page.getByTestId('rail-scroll').getByRole('button', { name, exact: true });

/** Presses an entry of the menu that a right click on a tile opens. */
const choose = async (view, name, entry) => {
  await tile(view, name).click({ button: 'right' });
  await view.choose(entry);
};

const refuseCopies = (view) =>
  view.page.evaluate(() => {
    navigator.clipboard.writeText = () => Promise.reject(new Error('Refused'));
    navigator.clipboard.write = () => Promise.reject(new Error('Refused'));
    document.execCommand = () => false;
  });

await mainViewSuite((check) => {
  check('the menu of a tile does what it says, and opens nothing', { at }, async (view) => {
    const { page, over } = view;
    await view.message(TIDES).waitFor();
    const here = page.url();
    await view.world('unread', LOOMS, { messages: 2 });
    await tile(view, 'Makers Guild').click({ button: 'right' });
    await over.getByRole('button', { name: 'Space Settings' }).waitFor();
    assert.deepEqual(await view.offered(), [
      'Mark as Read',
      'Pin',
      'Invite',
      'Copy Link',
      'Space Settings',
    ]);
    await view.choose('Mark as Read');
    await view.askedFor('rooms.markRead', { roomIds: [LOOMS, KILNS], private: false });
    await choose(view, 'Makers Guild', 'Pin');
    await page.locator('[data-pinned="true"]').waitFor();
    await choose(view, 'Makers Guild', 'Unpin');
    await page.locator('[data-pinned="true"]').waitFor({ state: 'detached' });
    await choose(view, 'Makers Guild', 'Copy Link');
    await view.copies(`https://matrix.to/#/${GUILD}?via=example.org`);
    await view.sees(view.message(TIDES), 'the room that was open');
    assert.equal(page.url(), here);
    // The picture's menu, from a page that is not Home.
    await tile(view, 'Makers Guild').click();
    await view.link('Lobby').waitFor();
    const lobby = page.url();
    await tile(view, 'Robin Vale: Home').click({ button: 'right' });
    await over.getByRole('button', { name: 'Mark Everything as Read' }).waitFor();
    assert.deepEqual(await view.offered(), ['Mark as Read', 'Mark Everything as Read']);
    await view.choose('Mark Everything as Read');
    await eventually(async () => (await view.asked('rooms.markRead')).length, 2);
    await page.waitForTimeout(200);
    assert.equal(page.url(), lobby);
  });

  check(
    'a closed folder counts a room once that is in two of its spaces',
    {
      world: [
        ...threeAccounts,
        folderOf([GUILD, CRAFTS]),
        folderOf(['!floor:example.net', '!wing:example.net'], OFFICE),
      ],
    },
    async (view) => {
      const counts = (count) =>
        eventually(
          () => view.page.getByRole('button', { name: 'Fold' }).allInnerTexts(),
          [`Ma\n\nCr${count}`, `Se\n\nWe${count}`]
        );
      await counts('');
      await view.world('unread', KILNS, { messages: 2, mentions: 1 });
      await view.world('unread', '!plans:example.net', { messages: 2 });
      await counts('\n\n2');
      await view.world('unread', KILNS, {});
      await view.world('unread', '!plans:example.net', {});
      await counts('');
    }
  );

  check(
    'a screen reader is told what is unread, and where',
    { world: threeAccounts },
    async (view) => {
      const { page } = view;
      const told = (locator, words) =>
        eventually(() => locator.first().getAttribute('aria-description'), words);
      const guild = tile(view, 'Makers Guild');
      const floor = tile(view, 'Second Floor');
      const harbor = page.getByRole('link', { name: 'Harbor Plans' });
      await guild.waitFor();
      for (const one of [guild, floor, harbor]) await told(one, null);
      await view.world('unread', KILNS, { messages: 2 });
      await told(guild, '2 unread');
      await view.world('unread', KILNS, { messages: 3, mentions: 1 });
      await told(guild, '3 unread, 1 of them for you');
      await view.world('unread', '!plans:example.net', { messages: 1 });
      await told(floor, '1 unread');
      await view.world('unread', '!harbor:example.org', { messages: 4 });
      await told(harbor, '4 unread');
      // With the two and the four that wait in other rooms.
      await told(tile(view, 'Robin Vale: Home'), '10 unread, 1 of them for you');
      // The focus takes the count off the row, not out of what is said.
      await harbor.focus();
      await told(harbor, '4 unread');
      for (const id of [KILNS, '!plans:example.net', '!harbor:example.org'])
        await view.world('unread', id, {});
      for (const one of [guild, floor, harbor]) await told(one, null);
    }
  );

  check(
    'the link to a space is copied, or it says that it was not',
    { at: `/${encodeURIComponent(GUILD)}/lobby/`, world: threeAccounts },
    async (view) => {
      const { page, over } = view;
      const refusal = page.getByText('Could not copy the link to the space.').first();
      const fromHeader = async () => {
        await view.button('Space options').click();
        await view.choose('Copy Link');
      };
      const ways = [
        { spaceId: GUILD, copy: () => choose(view, 'Makers Guild', 'Copy Link') },
        { spaceId: '!floor:example.net', copy: () => choose(view, 'Second Floor', 'Copy Link') },
        { spaceId: GUILD, copy: fromHeader },
      ];
      for (const { spaceId, copy } of ways) {
        await copy();
        await view.copies(`https://matrix.to/#/${spaceId}?via=example.org`);
        await over.getByRole('button', { name: 'Copy Link' }).waitFor({ state: 'detached' });
      }
      await refuseCopies(view);
      for (const { copy } of ways) {
        await copy();
        await refusal.waitFor();
        await view.button('Dismiss').click();
        await refusal.waitFor({ state: 'detached' });
      }
      // A room of the list says it too, with no room open.
      await view.world('refuse', 'room.via');
      await tile(view, 'Robin Vale: Home').click();
      await view.row('Attic').click({ button: 'right' });
      await view.choose('Copy Link');
      await page.getByText('Could not copy the link to the room.').first().waitFor();
      await view.button('Retry').waitFor();
    }
  );
});
