// One's own message is in sight once it is sent, wherever in the room one was
// and however slow the machine is.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { message, picture, pictureContent } from './support/mediaFiles.mjs';
import { goToNote, LAYOUTS, restingRows, TRAIL } from './support/timeline.mjs';

const slowMachine = { chromium: 'a slower processor' };

await mainViewSuite((check) => {
  /** The processor is this many times slower from now on. */
  const slow = async (view, rate) => {
    const protocol = await view.context.newCDPSession(view.page);
    await protocol.send('Emulation.setCPUThrottlingRate', { rate });
  };
  /**
   * What React has to draw for something that is no key or click waits for
   * its turn, as on a busy machine: frames come before it.
   */
  const drawLate = (view) =>
    view.page.evaluate(() => {
      const { postMessage } = MessagePort.prototype;
      MessagePort.prototype.postMessage = function late(...given) {
        setTimeout(() => postMessage.apply(this, given), 80);
      };
    });
  const send = async (view, text, meanwhile) => {
    await view.composer.click();
    await view.page.keyboard.type(text);
    await Promise.all([view.page.keyboard.press('Enter'), meanwhile?.()]);
  };
  /** In sight, and still once everything has come to rest. */
  const seenSent = async (view, text) => {
    await view.sees(view.message(text));
    await restingRows(view);
    await view.page.waitForTimeout(500);
    assert.equal(await view.inSight(view.message(text)), true, 'and stays');
    await view.button('Jump to Latest').waitFor({ state: 'detached' });
  };

  LAYOUTS.forEach(([on, screen]) => {
    check(`a message sent from far up${on}`, { screen }, async (view) => {
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      await goToNote(view, 60);
      assert.equal(await view.message('Trail note 260').count(), 0);
      await drawLate(view);
      await send(view, 'On my way');
      await seenSent(view, 'On my way');
    });
  });

  check('a message sent right after a jump to another', slowMachine, async (view) => {
    const { keyboard } = view.page;
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.world('patch', TRAIL, '$note-215', { highlighted: true });
    await view.button('Recent mentions').click();
    const mention = view.button('Go to the message of Bram Tenfold');
    await mention.waitFor();
    await slow(view, 6);
    await mention.click();
    await view.composer.click();
    await keyboard.type('On my', { delay: 60 });
    assert.equal(await view.inSight(view.message('Trail note 215')), true, 'there while typing');
    await keyboard.type(' way', { delay: 60 });
    await keyboard.press('Enter');
    await seenSent(view, 'On my way');
  });

  check('a message sent as older ones come in', slowMachine, async (view) => {
    await view.world('hold', 'timeline.paginate');
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await goToNote(view, 206);
    await slow(view, 6);
    await send(view, 'On my way', () => view.world('release', 'timeline.paginate'));
    await seenSent(view, 'On my way');
    await eventually(async () => (await view.asked('timeline.paginate')).length > 0, true);
  });

  check(
    'a message sent as a picture comes in, a little way up',
    { ...slowMachine, pictures: { pier: picture(600, 400) } },
    async (view) => {
      await view.openRoom('Trail Notes');
      await view.sees(view.message('Trail note 260'));
      await slow(view, 6);
      await view.wheel(-500);
      await send(view, 'On my way', () =>
        view.world('push', TRAIL, message('pier', pictureContent('pier', { w: 600, h: 400 })))
      );
      await seenSent(view, 'On my way');
    }
  );

  check(
    'a message sent from around a message of long ago',
    { ...slowMachine, at: `/home/${TRAIL}/$note-40` },
    async (view) => {
      await view.sees(view.message('Trail note 40'));
      await slow(view, 6);
      await send(view, 'On my way');
      await seenSent(view, 'On my way');
    }
  );
});
