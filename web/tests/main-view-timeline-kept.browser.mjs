// What the timeline shows stays as it is while the room goes on around it:
// the same picture, player and editor, and the focus where it was.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { message, mxc, picture, pictureContent, say, sound } from './support/mediaFiles.mjs';
import {
  drawnAnew,
  goToNote,
  HARBOR,
  LAYOUTS,
  markDrawn,
  ME,
  restingRows,
  TRAIL,
  words,
} from './support/timeline.mjs';

const pictures = { one: picture(300, 200), two: picture(300, 200), three: picture(300, 200) };
const shot = (name) => message(name, pictureContent(name, { w: 300, h: 200 }));

await mainViewSuite((check) => {
  check('a picture stays as others join it, and leave again', { pictures }, async (view) => {
    const shown = (name) => view.timeline.getByAltText(`${name}.png`);
    await say(view, shot('one'));
    await view.openRoom('Harbor Plans');
    await view.sees(shown('one'));
    await markDrawn(view, 'img[alt="one.png"]');
    await say(view, shot('two'));
    await view.sees(shown('two'));
    await say(view, shot('three'));
    // Further along the strip, out of sight.
    await shown('three').waitFor({ state: 'attached' });
    const top = async (name) => Math.round((await shown(name).boundingBox()).y);
    assert.equal(await top('one'), await top('two'), 'side by side');
    await view.world('remove', HARBOR, '$three');
    await view.world('remove', HARBOR, '$two');
    await eventually(() => shown('two').count(), 0);
    await view.sees(shown('one'));
    assert.deepEqual(await drawnAnew(view), []);
    // The first one leaves the others.
    await say(view, { ...shot('two'), id: '$again' }, shot('three'));
    await shown('three').waitFor({ state: 'attached' });
    await view.sees(shown('two'));
    await markDrawn(view, 'img[alt="two.png"], img[alt="three.png"]');
    const newest = shown('three').locator('visible=true');
    await view.world('patch', HARBOR, '$one', { body: { t: 'redacted' } });
    await eventually(() => shown('one').count(), 0);
    await view.world('remove', HARBOR, '$again');
    await eventually(() => shown('two').count(), 0);
    await view.sees(newest);
    const again = (await drawnAnew(view)).map((name) => name.split(' ')[0]);
    assert.deepEqual(again, []);
    // Alone again, its menu is that of its message.
    await newest.click({ button: 'right' });
    await view.over.getByRole('button', { name: 'Reply', exact: true }).waitFor();
  });

  LAYOUTS.forEach(([on, screen]) => {
    check(
      `the messages stay as they are when the backend starts over${on}`,
      { screen, pictures },
      async (view) => {
        const shotIn = message('one', pictureContent('one', { w: 300, h: 200 }));
        await view.world('push', TRAIL, shotIn, { ...shotIn, id: '$said', body: words('A pier') });
        await view.openRoom('Trail Notes');
        await view.sees(view.timeline.getByAltText('one.png'));
        await view.world('startOver', TRAIL, 1);
        await goToNote(view, 240);
        const places = async () =>
          (await restingRows(view)).map(({ top, bottom }) => `${top} ${bottom}`);
        const before = [await places(), await view.settled('Trail note')];
        await markDrawn(view, '[data-item-id], img[alt="one.png"]');
        await view.world('startOver', TRAIL, 8);
        const again = view.timeline.locator('[data-message-id="$note-240"]');
        await eventually(() => again.getAttribute('data-item-id'), '247');
        assert.deepEqual([await places(), await view.settled('Trail note')], before);
        assert.deepEqual(await drawnAnew(view), []);
      }
    );
  });

  check('the focus goes on in the message box when an edit is taken away', {}, async (view) => {
    await view.openRoom('Harbor Plans');
    await view.act('See you at the pier', 'Edit Message');
    await view.button('Save').waitFor();
    await view.page.keyboard.type(' early');
    await view.world('patch', HARBOR, '$pier', { body: { t: 'redacted' } });
    await view.button('Save').waitFor({ state: 'detached' });
    await view.page.getByText('The message was deleted while you were editing it.').waitFor();
    await view.ready();

    // The focus elsewhere stays where it is.
    await view.world('push', HARBOR, {
      id: '$again',
      sender: '@robin:example.org',
      text: 'See you at the bridge',
    });
    await view.act('See you at the bridge', 'Edit Message');
    await view.button('Save').waitFor();
    const search = view.page.getByPlaceholder('Search', { exact: true });
    await search.click();
    await view.world('patch', HARBOR, '$again', { body: { t: 'redacted' } });
    await view.button('Save').waitFor({ state: 'detached' });
    await view.page.waitForTimeout(200);
    assert.equal(await search.evaluate((field) => field === document.activeElement), true);
  });

  /** Scrolls up over more messages than the page holds at a time. */
  const scrollFar = async (view) => {
    await eventually(async () => {
      await view.wheel(-1500);
      return view.inSight(view.message('Trail note 40'));
    }, true);
    await restingRows(view);
  };

  check('an edit goes on wherever one scrolls meanwhile', {}, async (view) => {
    await view.world('push', TRAIL, { id: '$mine', sender: ME, text: 'My own note' });
    await view.openRoom('Trail Notes');
    await view.act('My own note', 'Edit Message');
    await view.button('Save').waitFor();
    await view.page.keyboard.type(' with more');
    await scrollFar(view);
    // The keys still go to it.
    await view.page.keyboard.type(' to say');
    const editor = view.timeline.getByRole('textbox');
    await eventually(() => editor.innerText(), 'My own note with more to say');
    await scrollFar(view);
    await view.button('Jump to Latest').click();
    await view.sees(editor);
    assert.equal(await editor.innerText(), 'My own note with more to say');
    await view.button('Save').click();
    await view.timeline.getByText('My own note with more to say').waitFor();
    await view.sees(view.timeline.getByText('My own note with more to say'));
    assert.match(await view.composer.innerText(), /^\W*Send a message\.\.\.$/, 'nothing there');
  });

  check('an edit goes on when the backend starts over', {}, async (view) => {
    await view.world('push', TRAIL, { id: '$mine', sender: ME, text: 'My own note' });
    await view.openRoom('Trail Notes');
    await view.act('My own note', 'Edit Message');
    await view.button('Save').waitFor();
    await view.page.keyboard.type(' with more');
    await view.world('startOver', TRAIL, 1);
    const row = view.timeline.locator('[data-message-id="$mine"]');
    await eventually(() => row.getAttribute('data-item-id'), '261');
    await view.page.keyboard.type(' to say');
    const editor = view.timeline.getByRole('textbox');
    await eventually(() => editor.innerText(), 'My own note with more to say');
    await view.button('Save').click();
    await view.button('Save').waitFor({ state: 'detached' });
    await view.sees(view.timeline.getByText('My own note with more to say'));
    const [{ itemId }] = await view.asked('timeline.edit');
    assert.equal(itemId, '261', 'the message as it is called now');
  });

  check('a sound plays on while one scrolls far away', { sound: true }, async (view) => {
    view.pictures = { tune: sound(60) };
    const content = {
      msgtype: 'm.audio',
      body: 'tune.wav',
      url: mxc('tune'),
      info: { mimetype: 'audio/wav', duration: 60_000 },
    };
    await view.world('push', TRAIL, message('tune', content));
    await view.openRoom('Trail Notes');
    await view.sees(view.message('Trail note 260'));
    await view.timeline.getByRole('button', { name: 'Play' }).click();
    const playing = () =>
      view.timeline.evaluate((timeline) =>
        Array.from(timeline.querySelectorAll('audio'), ({ paused, currentTime }) =>
          paused ? 0 : currentTime
        ).find((at) => at > 0)
      );
    await eventually(async () => (await playing()) > 0, true);
    await scrollFar(view);
    const far = await playing();
    assert.ok(far > 0, 'it plays there');
    await eventually(async () => (await playing()) > far, true);
    // At the newest messages again, and as many more come: still the same sound.
    await view.button('Jump to Latest').click();
    const many = Array.from({ length: 120 }, (_, index) => ({
      id: `$many-${index + 1}`,
      sender: '@ada:example.org',
      text: `Many ${index + 1}`,
    }));
    await view.world('push', TRAIL, ...many);
    await view.sees(view.message('Many 120'));
    await eventually(async () => (await playing()) > far, true);
  });
});
