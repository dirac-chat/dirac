// The rail at the left edge, in the whole app on the mock backend: accounts
// with their spaces and folders, what is unread in them, their menus, and
// what is dragged there.
import { mainViewSuite } from './support/mainView.mjs';
import { GUILD, threeAccounts } from './support/spaceTree.mjs';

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
