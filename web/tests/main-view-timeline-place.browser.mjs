// What one reads in the timeline stays where it is, to the pixel, whatever
// comes, changes or goes around it.

import assert from 'node:assert/strict';
import { mainViewSuite } from './support/mainView.mjs';
import {
  LAYOUTS,
  long,
  readTrail,
  restingRows,
  rows,
  stayed,
  thumbsUp,
  TRAIL,
  words,
} from './support/timeline.mjs';

await mainViewSuite((check) => {
  LAYOUTS.forEach(([on, screen]) => {
    check(
      `a message cut off at the top changes without moving the others${on}`,
      { screen },
      async (view) => {
        const before = await readTrail(view, 30);
        const [{ id: cut }] = before;
        await view.world('patch', TRAIL, cut, thumbsUp);
        await view.timeline.getByRole('button', { name: /👍/ }).waitFor();
        await stayed(view, before, 'a reaction comes', cut);
        await view.world('patch', TRAIL, cut, { reactions: [] });
        await stayed(view, before, 'and goes');
        await view.world('patch', TRAIL, cut, { body: words(long(30)), edited: true });
        await view.timeline.getByText(long(30)).waitFor({ state: 'attached' });
        await stayed(view, before, 'it is edited, longer', cut);
        await view.world('patch', TRAIL, cut, { body: words('Short'), edited: true });
        await stayed(view, before, 'and shorter', cut);
      }
    );

    check(
      `a long message being read stays as it grows at its end${on}`,
      { screen },
      async (view) => {
        await view.world('patch', TRAIL, '$note-240', { body: words(long(150)) });
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        const text = view.message(long(150));
        // To where only a little of it is above the view.
        for (;;) {
          // eslint-disable-next-line no-await-in-loop
          const [{ id, top }] = await restingRows(view);
          if (id === '$note-240' && top < -20 && top > -120) break;
          // eslint-disable-next-line no-await-in-loop
          await view.wheel(id === '$note-240' && top < -120 ? top + 60 : -150);
        }
        const before = await restingRows(view);
        await view.world('patch', TRAIL, '$note-240', thumbsUp);
        await view.timeline.getByRole('button', { name: /👍/ }).waitFor({ state: 'attached' });
        const { id, top } = (await rows(view))[0];
        assert.deepEqual({ id, top }, { id: '$note-240', top: before[0].top });
        await view.sees(text);
      }
    );
  });
});
