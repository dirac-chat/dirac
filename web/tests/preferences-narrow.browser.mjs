// Every page of the settings, a room's and a space's among them, on narrow
// phones, with long names everywhere: at 320 and 360 px, at 100% and 130%
// text size. On each page no text is squeezed into a narrow column, no word
// is broken across lines, nothing reaches past the screen's edge and no two
// controls overlap. PREFERENCES_ONLY and PREFERENCES_SHOTS as in
// `support/preferencesSuite.mjs`.
/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import { crampedOn } from './support/cramped.mjs';
import { lostNames } from './support/largeLetters.mjs';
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

/** Makes all letters twice as large. */
const twiceAsLarge = (page) =>
  page.evaluate(async () => {
    document.documentElement.style.fontSize = '200%';
    for (let frames = 0; frames < 3; frames += 1) await new Promise(requestAnimationFrame);
  });
const uncut = (locator) => locator.evaluate((one) => one.scrollWidth <= one.clientWidth);
/** Where the words themselves stand, not the box they are in. */
const placesOf = (locator) =>
  locator.evaluateAll((all) =>
    all.map((one) => {
      const words = document.createRange();
      words.selectNodeContents(one);
      const { left, right } = words.getBoundingClientRect();
      return { left, right };
    })
  );

check(
  'with letters twice as large a long menu stands within the screen',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: 'settings=appearance',
      viewport: { width: 360, height: HEIGHT },
    });
    await twiceAsLarge(page);
    await settings.getByRole('button', { name: /^Time zone: / }).tap();
    const zone = page.getByText('Africa/Accra', { exact: true });
    await zone.waitFor();
    const [{ left, right }] = await placesOf(zone);
    assert.ok(left >= 0 && right <= 360, `from ${left} to ${right}`);
    await done();
  },
  ['phone']
);

check(
  'with letters twice as large a page says whether it is for everyone',
  async (view) => {
    for (const [name, title, words] of [
      ['mine-notifications', 'Notifications', /^Only you/],
      ['permissions', 'Permissions', /^Everyone$/],
    ]) {
      const { settings, done } = await open(view, {
        at: at(ASTRO, name),
        viewport: { width: 390, height: HEIGHT },
      });
      const whose = settings.locator('header').getByText(words);
      await whose.waitFor();
      assert.deepEqual(await lostNames(settings, 'header h1, header span'), []);
      assert.ok(await uncut(settings.getByRole('heading', { level: 1, name: title })));
      if (name === 'permissions') assert.ok(await uncut(whose));
      const [page, chip] = await Promise.all(
        [settings.getByTestId('settings-page'), whose].map((one) => one.boundingBox())
      );
      assert.ok(chip.y + chip.height <= page.y, 'above what scrolls');
      await done();
    }
  },
  ['phone']
);

check(
  'with letters twice as large the names over the columns do not touch',
  async (view) => {
    const { page, settings, done } = await open(view, {
      at: at(ASTRO, 'mine-notifications'),
      viewport: { width: 360, height: HEIGHT },
    });
    await twiceAsLarge(page);
    const names = ['Usual', 'Sound', 'Silent', 'Mark', 'Nothing'];
    const heads = settings
      .locator('span[aria-hidden=true] > span')
      .filter({ hasText: new RegExp(`^(${names.join('|')})$`) });
    await heads.first().waitFor();
    assert.deepEqual(await heads.allInnerTexts(), names);
    const places = await placesOf(heads);
    const touching = names.filter((_, i) => i > 0 && places[i].left < places[i - 1].right + 4);
    assert.deepEqual(touching, []);
    assert.ok(places.at(-1).right <= 360);
    await done();
  },
  ['phone']
);

await run();
