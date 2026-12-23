// What the timeline shows stays as it is while the room goes on around it:
// the same picture, player and editor, and the focus where it was.

import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import { message, picture, pictureContent, say } from './support/mediaFiles.mjs';
import { drawnAnew, HARBOR, markDrawn } from './support/timeline.mjs';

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
    // Alone again, its menu is that of its message.
    await shown('one').click({ button: 'right' });
    await view.over.getByRole('button', { name: 'Reply', exact: true }).waitFor();
  });
});
