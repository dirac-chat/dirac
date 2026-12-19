// A room opening at its newest message mounts a screenful of rows first and
// the rest above them once it has shown: the rows it showed first stay the
// same elements, and the view stays at the newest message. On a wide window
// and on a phone. It needs what the `app` suite needs; see the README.

import assert from 'node:assert/strict';
import { PATIENCE, readAccounts, readPage } from './support/readSuite.mjs';

const { me, friend, markers, room } = await readAccounts();
const start = await room('Lobby');
await markers(start.roomId, start.latest, start.latest);
const tall = (text) => [text, 'and a line', 'and another', 'and one more'].join('\n');

/** A room read to its end, with far more rows than the opening ones. */
const readRoom = async (name) => {
  const roomId = await me.createRoom({ name, preset: 'public_chat' });
  await friend.join(roomId);
  let latest = '';
  for (let index = 1; index <= 60; index += 1) {
    // eslint-disable-next-line no-await-in-loop
    latest = await friend.send(roomId, tall(`${name} said ${index}`));
  }
  await markers(roomId, latest, latest);
  return { roomId, name, latest };
};
const wide = await readRoom('Opening wide');
const phone = await readRoom('Opening phone');

const { page, signIn, finish } = await readPage(me);
await signIn(start);

/**
 * Opens `target` and follows every frame until its rows have all mounted:
 * the rows of the first frame that shows the room, and the view's distance
 * from its end then and once the rest have mounted.
 */
const openAndWatch = async (target) => {
  const watched = page.evaluate(
    (prefix) =>
      new Promise((resolve) => {
        const began = performance.now();
        let first;
        let firstFromBottom;
        let grownAt;
        const tick = () => {
          const scroll = document.querySelector('[data-testid="timeline"]');
          const rows = scroll
            ? [...scroll.querySelectorAll('[data-item-id]')].filter((row) =>
                row.innerText.includes(prefix)
              )
            : [];
          const fromBottom = scroll
            ? Math.round(scroll.scrollHeight - scroll.scrollTop - scroll.clientHeight)
            : 0;
          if (!first && rows.length > 0) {
            first = rows;
            firstFromBottom = fromBottom;
          }
          if (first && grownAt === undefined && rows.length > first.length) {
            grownAt = performance.now();
          }
          const settled = grownAt !== undefined && performance.now() - grownAt > 1500;
          if (settled || performance.now() - began > 20_000) {
            resolve({
              first: first?.length ?? 0,
              all: rows.length,
              grew: grownAt !== undefined,
              detached: (first ?? []).filter((row) => !row.isConnected).length,
              replaced: (first ?? []).filter(
                (row) =>
                  row.isConnected &&
                  scroll?.querySelector(`[data-item-id="${row.dataset.itemId}"]`) !== row
              ).length,
              firstFromBottom,
              fromBottom,
            });
            return;
          }
          requestAnimationFrame(tick);
        };
        requestAnimationFrame(tick);
      }),
    `${target.name} said`
  );
  await page.evaluate((id) => {
    window.location.hash = `#/home/${id}`;
  }, target.roomId);
  await page.getByTestId('room-title').getByText(target.name, { exact: true }).waitFor(PATIENCE);
  return watched;
};

const results = [];
for (const [target, size] of [
  [wide, { width: 1280, height: 720 }],
  [phone, { width: 390, height: 800 }],
]) {
  // eslint-disable-next-line no-await-in-loop
  await page.setViewportSize(size);
  // eslint-disable-next-line no-await-in-loop
  const seen = await openAndWatch(target);
  console.log(`${target.name}: ${JSON.stringify(seen)}`);
  results.push(seen);
  assert.ok(seen.first > 0, `${target.name}: the room showed rows`);
  assert.ok(seen.grew, `${target.name}: more rows mounted after the first ones`);
  assert.equal(seen.detached, 0, `${target.name}: rows shown first were taken off the page`);
  assert.equal(seen.replaced, 0, `${target.name}: rows shown first were drawn again anew`);
  assert.ok(
    seen.firstFromBottom <= 4 && seen.fromBottom <= 4,
    `${target.name}: the view left the newest message (${seen.firstFromBottom}, then ${seen.fromBottom} pixels above it)`
  );
}
await finish(
  `opening rows stay: ${results.map((seen) => `${seen.first} of ${seen.all}`).join(', ')}`
);
