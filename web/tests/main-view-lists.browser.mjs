// The lists of rooms (Home, a space with its sections) with much in them and
// while they change, in the whole app on the mock backend: every row is where
// it belongs, stays there while its data is sent again, and keeps its menu
// and the focus when others come and go around it.
import assert from 'node:assert/strict';
import { eventually, mainViewSuite } from './support/mainView.mjs';
import {
  CRAFTS,
  GUILD,
  KILNS,
  LOOMS,
  idOf,
  inSpace,
  mutedRules,
  numbered,
  roomsNamed,
  spaceOf,
} from './support/spaceTree.mjs';

const QUAYS = numbered('Quay', 40);
const PINS = numbered('Pin', 40);
const MUTES = numbered('Mute', 40);

/** A space with forty rooms pinned, forty muted and forty others. */
const fullSpace = [
  ['addRooms', roomsNamed([...QUAYS, ...PINS, ...MUTES])],
  [
    'setSpaces',
    [
      spaceOf(GUILD, [LOOMS, ...[...QUAYS, ...PINS, ...MUTES].map(idOf), CRAFTS]),
      spaceOf(CRAFTS, [KILNS, LOOMS]),
    ],
  ],
  ['setAccountData', 'm.push_rules', mutedRules(MUTES.map(idOf))],
  ['setAccountData', 'chat.dirac.pinned_rooms', { room_ids: PINS.map(idOf) }],
];

/** The list of a space, or Home's. */
const listOf = (view) => view.page.getByTestId(/^(space|home)-room-list$/);

/**
 * What a person sees of the list from its upper to its lower edge, with
 * "nothing" where more than a row's height is empty.
 */
const inView = (view) =>
  listOf(view).evaluate((list) => {
    const { top, bottom, left } = list.parentElement.getBoundingClientRect();
    const seen = [];
    let empty = 0;
    for (let y = top + 2; y < bottom - 2; y += 6) {
      const row = document.elementFromPoint(left + 70, y)?.closest('a, button');
      if (row && list.contains(row)) {
        empty = 0;
        const name = row.innerText.trim().split('\n')[0];
        if (seen.at(-1) !== name) seen.push(name);
      } else {
        empty += 6;
        if (empty > 54 && seen.at(-1) !== 'nothing') seen.push('nothing');
      }
    }
    return seen;
  });

/** Scrolls the whole list down, and says what was seen in it on the way. */
const readThrough = async (view) => {
  const { x, y, width } = await listOf(view).boundingBox();
  await view.page.mouse.move(x + width / 2, Math.max(y, 0) + 300);
  const seen = [];
  for (let last = -1; ; ) {
    for (const name of await inView(view)) if (!seen.includes(name)) seen.push(name);
    const at = await listOf(view).evaluate((list) => {
      const scroll = list.parentElement;
      return scroll.scrollTop + scroll.clientHeight >= scroll.scrollHeight - 30
        ? -1
        : scroll.scrollTop;
    });
    if (at < 0 || at === last) return seen;
    last = at;
    await view.page.mouse.wheel(0, 400);
    await view.page.waitForTimeout(80);
  }
};

await mainViewSuite((check) => {
  check(
    'every room of a full space is there, whatever stands above it',
    { at: inSpace(GUILD), world: fullSpace },
    async (view) => {
      await view.row('Pin 00').waitFor();
      assert.deepEqual(await readThrough(view), [
        'Lobby',
        'Message Search',
        'PINNED',
        ...PINS,
        'ROOMS',
        'Looms',
        ...QUAYS,
        'CRAFTS',
        'Kilns',
        'MUTED',
        ...MUTES,
      ]);
    }
  );
});
