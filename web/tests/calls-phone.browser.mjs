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

await callSuite((check) => {
  check('a call takes the page, with all its buttons on it', inHarbor, async (view, call) => {
    await call.start();
    await call.sees(true);
    await view.seesNot(view.message(PIER));
    await eventually(() => call.bar.count(), 0, 'no second set of buttons');
    const { width } = view.page.viewportSize();
    for (const name of [
      'Turn Off Microphone',
      'Turn Off Sound',
      'Start Camera',
      'Open Chat',
      'Call options',
      'End',
    ]) {
      const box = await view.button(name).first().boundingBox();
      assert.ok(box.x >= 0 && box.x + box.width <= width, `${name} is on the page`);
      await view.sees(view.button(name).first());
    }
    await view.button('Turn Off Microphone').tap();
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
    await call.bar.getByRole('button', { name: 'Turn Off Microphone' }).tap();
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
    await call.bar.getByRole('button', { name: 'Turn Off Microphone' }).tap();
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
});
