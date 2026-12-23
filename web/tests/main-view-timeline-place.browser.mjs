// What one reads in the timeline stays where it is, to the pixel, whatever
// comes, changes or goes around it.

import assert from 'node:assert/strict';
import { mainViewSuite } from './support/mainView.mjs';
import {
  goToNote,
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
      `a message deleted at the top leaves those below in place${on}`,
      { screen },
      async (view) => {
        const before = await readTrail(view, 30);
        const [{ id: cut }, { id: first }, , { id: fourth }] = before;
        // The first whole one: what is cut off above it comes down.
        await view.world('remove', TRAIL, first);
        await stayed(view, before, 'the first whole one', cut);
        const now = await restingRows(view);
        await view.world('remove', TRAIL, now[0].id);
        await stayed(view, now, 'the one cut off', now[0].id);
        // Further down, the gap closes from below.
        const until = before.findIndex(({ id }) => id === fourth);
        const below = before.slice(until + 1).map(({ id }) => id);
        const last = await restingRows(view);
        await view.world('remove', TRAIL, fourth);
        await stayed(view, last, 'one in the middle', ...below);
      }
    );

    check(
      `many messages deleted at once leave what is left in place${on}`,
      { screen },
      async (view) => {
        const before = await readTrail(view, 30);
        const kept = before.at(-3);
        const events = await view.world('eventsOf', TRAIL);
        const gone = events.findIndex(({ id }) => id === kept.id);
        await view.world('history', TRAIL, [...events.slice(0, gone - 30), ...events.slice(gone)]);
        await view
          .message(events[gone - 1].body.content.body)
          .first()
          .waitFor({ state: 'detached' });
        const after = await restingRows(view);
        assert.equal(after.find(({ id }) => id === kept.id)?.top, kept.top);
      }
    );

    check(
      `messages that leave the history far above move nothing${on}`,
      { screen },
      async (view) => {
        // Up to where older messages were loaded, and more are mounted above.
        await view.openRoom('Trail Notes');
        await view.sees(view.message('Trail note 260'));
        await goToNote(view, 175);
        await view.message('Trail note 130').waitFor({ state: 'attached' });
        const before = await restingRows(view);
        const events = await view.world('eventsOf', TRAIL);
        await view.world('history', TRAIL, events.slice(150), 110);
        await view.message('Trail note 130').waitFor({ state: 'detached' });
        assert.deepEqual(await restingRows(view), before);
        // One by one from there on, and at the other end.
        await view.world('remove', TRAIL, '$note-151');
        await view.world('remove', TRAIL, '$note-260');
        assert.deepEqual(await restingRows(view), before);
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
