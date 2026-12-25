// Every page of the settings, a room's and a space's among them, on narrow
// phones, with long names everywhere: at 320 and 360 px, at 100% and 130%
// text size. On each page no text is squeezed into a narrow column, no word
// is broken across lines, nothing reaches past the screen's edge and no two
// controls overlap. PREFERENCES_ONLY and PREFERENCES_SHOTS as in
// `support/preferencesSuite.mjs`.
/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { crampedOn } from './support/cramped.mjs';
import { MIKA, preferencesSuite } from './support/preferencesSuite.mjs';

const { check, inWorld, open, run, shoot } = await preferencesSuite('PREFERENCES_NARROW');

const ASTRO = '!astro:harbor.example';
const SKY = '!sky:harbor.example';
const HEIGHT = 800;
const NAMES = {
  me: 'Maximiliana Constantinopoulou-Abernathy of the Wolfeschlegelsteinhausen Family',
  friend: 'Bartholomew Featherstonehaugh-Cholmondeley the Third',
  room: 'Interdepartmental Coordination Room for the Quarterly Planning Committee',
  space: 'Northwestern Regional Association of Independent Community Libraries',
  topic:
    'Agenda, minutes and follow-up items for the committee that coordinates quarterly planning across every department.',
  device: 'Workstation in the Northwest Engineering Laboratory Annex Building',
  pack: 'Celebrations, Reactions and Assorted Seasonal Stickers',
};

/** Gives everything that has a name a long one. */
const lengthen = (page) =>
  inWorld(
    page,
    `const { names, me, astro, sky } = value;
     world.profile({ displayName: names.me });
     world.devices((all) => all.map((one) => ({ ...one, displayName: names.device })));
     const rename = (room, name) => {
       world.rooms.set(room, 'm.room.name', { name });
       world.rooms.set(room, 'm.room.topic', { topic: names.topic });
       world.rooms.arrive(room, [
         { userId: me, displayName: names.me },
         { userId: '@bartholomew.featherstonehaugh:libraries.example', displayName: names.friend },
       ]);
     };
     rename(astro, names.room);
     rename(sky, names.space);
     const pack = world.rooms.state(astro, 'im.ponies.room_emotes', 'sky');
     world.rooms.set(
       astro,
       'im.ponies.room_emotes',
       { ...pack, pack: { ...pack?.pack, display_name: names.pack } },
       'sky'
     );
     const own = world.read(me, 'im.ponies.user_emotes');
     world.write(me, 'im.ponies.user_emotes', {
       ...own,
       pack: { ...own?.pack, display_name: names.pack },
     });`,
    { names: NAMES, me: MIKA, astro: ASTRO, sky: SKY }
  );

const at = (room, page, more = '') =>
  `settings=${page}&settingsRoom=${encodeURIComponent(room)}${more}`;
/** @type {[name: string, at: string, query?: string][]} */
const PAGES = [
  ['menu', 'settings=menu'],
  ['account', 'settings=account'],
  ['notifications', 'settings=notifications'],
  ['privacy', 'settings=privacy'],
  ['devices', 'settings=devices'],
  ['emojis', 'settings=emojis'],
  ['own-pack', 'settings=ownPack'],
  ['appearance', 'settings=appearance'],
  ['messages', 'settings=messages'],
  ['media', 'settings=media'],
  ['android-app', 'settings=app', 'host=android'],
  ['browser', 'settings=app', 'host=server'],
  ['storage', 'settings=storage', 'host=server'],
  ['indexed-rooms', 'settings=indexedRooms'],
  ['developer', 'settings=developer'],
  ['about', 'settings=about'],
  ['room-menu', at(ASTRO, 'menu')],
  ['room-notifications', at(ASTRO, 'mine-notifications')],
  ['room-media', at(ASTRO, 'mine-media')],
  ['room-overview', at(ASTRO, 'overview')],
  ['room-access', at(ASTRO, 'access')],
  ['room-members', at(ASTRO, 'members')],
  ['room-permissions', at(ASTRO, 'permissions')],
  ['room-roles', at(ASTRO, 'roles')],
  ['room-emojis', at(ASTRO, 'emojis')],
  ['room-pack', at(ASTRO, 'emojis', '&settingsPack=sky')],
  ['room-advanced', at(ASTRO, 'advanced')],
  ['space-menu', at(SKY, 'menu')],
  ['space-rail', at(SKY, 'mine-rail')],
  ['space-overview', at(SKY, 'overview')],
  ['space-access', at(SKY, 'access')],
  ['space-permissions', at(SKY, 'permissions')],
  ['space-advanced', at(SKY, 'advanced')],
];

PAGES.forEach(([name, address, query]) =>
  check(
    `${name}: everything has the room it needs`,
    async (view) => {
      const { page, settings, done } = await open(view, {
        at: address,
        query,
        viewport: { width: 320, height: HEIGHT },
        stored: { settings: { developerTools: true } },
      });
      await lengthen(page);
      const found = [];
      for (const width of [320, 360]) {
        for (const size of [100, 130]) {
          await page.setViewportSize({ width, height: HEIGHT });
          await page.evaluate((percent) => {
            document.documentElement.style.fontSize = `${percent}%`;
          }, size);
          await page.waitForTimeout(200);
          // The whole page at once: only what is on the screen is looked at.
          const more = await settings.evaluate((area) =>
            Math.max(
              0,
              ...[...area.querySelectorAll('*')].map((one) =>
                /auto|scroll/.test(getComputedStyle(one).overflowY)
                  ? one.scrollHeight - one.clientHeight
                  : 0
              )
            )
          );
          await page.setViewportSize({ width, height: Math.min(HEIGHT + more, 8000) });
          await page.waitForTimeout(200);
          const title = settings.getByRole('heading', { level: 1 });
          if (size === 100 && (await title.count()) > 0) {
            const cut = await title.first().evaluate((name) => name.scrollWidth > name.clientWidth);
            if (cut) found.push(`${width} px: the page's name is cut`);
          }
          found.push(...(await crampedOn(page)).map((one) => `${width} px, ${size}%: ${one}`));
          await shoot(page, `narrow-${name}-${width}-${size}`, view);
        }
      }
      assert.deepEqual(found, []);
      await done();
    },
    ['phone']
  )
);

// A role's name on the button that picks one: two lines at the usual size, all of it at a larger.
[100, 200].forEach((pageZoom) =>
  check(
    `a long name on a menu's button at ${pageZoom}%`,
    async (view) => {
      const { page, settings, done } = await open(view, {
        at: at(ASTRO, 'permissions'),
        viewport: { width: 390, height: HEIGHT },
        stored: { settings: { pageZoom } },
      });
      await inWorld(
        page,
        `const tags = Object.fromEntries(
           [0, 50, 100].map((level) => [level, { name: value.name }])
         );
         world.rooms.set(value.room, 'in.cinny.room.power_level_tags', tags);`,
        { room: ASTRO, name: `${NAMES.room} and ${NAMES.space}` }
      );
      const button = settings
        .locator('button[aria-haspopup="menu"]')
        .getByText(NAMES.room, { exact: false })
        .first();
      await button.waitFor();
      const seen = await button.evaluate((text) => {
        const around = text.closest('button');
        return {
          lines: Math.round(text.clientHeight / parseFloat(getComputedStyle(text).lineHeight)),
          cut: text.scrollHeight > text.clientHeight + 2,
          inside: text.getBoundingClientRect().bottom <= around.getBoundingClientRect().bottom,
        };
      });
      if (pageZoom === 100) assert.deepEqual(seen, { lines: 2, cut: true, inside: true });
      else {
        assert.ok(seen.lines > 2, `it takes ${seen.lines} lines`);
        assert.deepEqual([seen.cut, seen.inside], [false, true]);
      }
      await shoot(page, `narrow-long-role-${pageZoom}`, view);
      await done();
    },
    ['phone']
  )
);

await run();
