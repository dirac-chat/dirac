// How the board of files and the cards of what is on its way stand in the
// window, on a computer, a tablet and phones, in the whole app on the mock
// backend.
import assert from 'node:assert/strict';
import { composerSuite, eventually, picture, words } from './support/composer.mjs';

const DEVICES = {
  computer: {},
  'narrow window': { screen: { viewport: { width: 720, height: 600 } } },
  tablet: { phone: true, screen: { viewport: { width: 800, height: 1280 } } },
  phone: { phone: true },
  'small phone': { phone: true, screen: { viewport: { width: 320, height: 568 } } },
};
const LONG = `${'a very long name '.repeat(12)}.txt`;

const boxOf = async (locator) => {
  const box = await locator.boundingBox();
  assert.ok(box, `on the page: ${locator}`);
  return { ...box, right: box.x + box.width, bottom: box.y + box.height };
};
/** The message box with its buttons and everything above it that takes room. */
const field = (view) => boxOf(view.page.locator('[data-room-composer]'));

composerSuite((check) => {
  for (const [device, options] of Object.entries(DEVICES)) {
    check(`the board stands over the messages: ${device}`, options, async (composer, view) => {
      const { page } = composer;
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      await composer.paste([words(LONG), picture('roof.png', 300, 200)]);
      await composer.has(LONG.trim(), 'roof.png');
      await composer.board.locator('img').waitFor();
      const window_ = page.viewportSize();
      const room = await field(view);
      const board = await boxOf(composer.board);
      // Right over the message box and at its right end, 400 pixels wide or all of it.
      assert.ok(Math.abs(board.width - Math.min(400, room.width)) <= 1, `${board.width} wide`);
      assert.ok(Math.abs(board.right - room.right) <= 1);
      assert.ok(Math.abs(room.y - board.bottom - 8) <= 1, 'a gap of 8 pixels');
      assert.ok(board.x >= 0 && board.right <= window_.width);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), window_.width);

      // A long name takes one line and leaves the buttons in sight.
      const name = await boxOf(composer.board.getByText(LONG, { exact: true }));
      assert.ok(name.height < 30, `one line: ${name.height}`);
      for (const label of ['Move up', 'Move down', 'Cancel Upload']) {
        const button = await boxOf(view.button(label).first());
        assert.ok(button.right <= board.right && button.x >= name.right, label);
      }
      const drawn = await boxOf(composer.board.locator('img'));
      assert.ok(drawn.height >= 150 && drawn.right <= board.right);

      // Many files scroll within it, under the room's name.
      const { height } = await boxOf(view.timeline);
      await composer.paste(Array.from({ length: 30 }, (_, index) => words(`note-${index}.txt`)));
      await eventually(async () => (await composer.staged()).length, 32);
      const full = await boxOf(composer.board);
      assert.ok(Math.abs(full.bottom - board.bottom) <= 1);
      assert.ok(full.height <= Math.max(450, height * 0.6) + 1, `${full.height} high`);
      assert.ok(full.height >= Math.min(400, height * 0.6), `${full.height} high`);
      const send = await boxOf(composer.board.getByRole('button', { name: 'Send' }));
      assert.ok(send.bottom <= full.bottom, 'its foot stays');
    });

    check(`cards of what is on its way fit: ${device}`, options, async (composer, view) => {
      const { page } = composer;
      await view.button('Attach').and(page.locator(':enabled')).waitFor();
      const reason = 'You may not post here since the room was replaced by another one last week';
      await view.world('refuse', 'timeline.sendAttachment', reason);
      await composer.paste(Array.from({ length: 6 }, (_, index) => picture(`roof-${index}.png`)));
      await eventually(async () => (await composer.staged()).length, 6);
      await composer.write(LONG.trim());
      await composer.board.getByRole('button', { name: 'Send' }).click();
      await view.button('Retry').waitFor();
      const card = await boxOf(composer.cards);
      const room = await field(view);
      assert.ok(card.x >= room.x - 1 && card.right <= room.right + 1);
      // Four pictures, and how many more there are.
      assert.equal(await composer.cards.locator('img').count(), 4);
      await composer.cards.getByText('+2', { exact: true }).waitFor();
      for (const label of ['Cancel message', 'Retry', 'Remove']) {
        const button = await boxOf(view.button(label));
        assert.ok(button.x >= card.x && button.right <= card.right, label);
        assert.ok(await view.inSight(view.button(label)), label);
      }
      // The words are cut short, but some of them show; the reason shows whole.
      const caption = await boxOf(composer.cards.getByText(LONG.trim(), { exact: true }));
      assert.ok(caption.width >= 60 && caption.height < 30, `${caption.width} for the words`);
      // The button that cancels stands behind them, on the same line.
      const cross = await boxOf(view.button('Cancel message'));
      assert.ok(cross.x >= caption.right - 1 && cross.y < caption.bottom, 'beside the words');
      const why = await boxOf(composer.cards.getByText(`Failed — ${reason}`));
      assert.ok(why.x >= card.x && why.right <= card.right, 'the reason');
      assert.equal(
        await page.evaluate(() => document.documentElement.scrollWidth),
        page.viewportSize().width
      );
    });
  }
});
