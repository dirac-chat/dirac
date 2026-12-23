// Proves the screen comparison (`screen-compare.mjs`) on this checkout:
//
//   node tests/screen-compare.proof.mjs [same] [changes] [letters]
//
// `same` compares one build with itself, every screen, five times: nothing
// may differ. `changes` makes ten small changes on purpose, each in a copy of
// the app, and compares a screen that shows it: each must be told, and
// nothing else. `letters` has every letter drawn a shade heavier in the same
// place: nothing may differ. Without a name all three run.

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { WEB, buildCopy, copyApp } from './support/screenBuilds.mjs';
import {
  compareBuilds,
  findBrowser,
  groupDifferences,
  planScreens,
} from './support/screenRun.mjs';

const RUNS = 5;

/**
 * Each change: what it is, the file and text it changes, the screen and width
 * that show it, and what must be said of it. All that is said must be of a
 * kind in `kinds`, and `where` narrows it to a state or theme.
 */
const CHANGES = [
  {
    what: 'the rows of the room list one pixel taller',
    file: 'src/app/components/nav/styles.css.ts',
    from: '  minHeight: toRem(36),',
    to: '  minHeight: toRem(37),',
    screen: 'home',
    says: /1 px (down|taller)/,
    kinds: ['place'],
  },
  {
    what: 'the senders of messages one pixel to the right',
    file: 'src/app/components/message/layout/layout.css.ts',
    from: '  fontWeight: 550,',
    to: "  fontWeight: 550,\n  position: 'relative',\n  left: 1,",
    screen: 'room',
    says: /moved 1 px to the right/,
    kinds: ['place'],
  },
  {
    what: 'the rail one color step lighter in light',
    file: 'src/colors.css.ts',
    from: "  Rail: '#E8E8E8',",
    to: "  Rail: '#E8E8E9',",
    screen: 'home',
    says: /background-color: rgb\(232, 232, 232\) → rgb\(232, 232, 233\)/,
    kinds: ['style'],
    where: { theme: 'light' },
  },
  {
    what: 'the tiles of the rail one color step lighter in dark',
    file: 'src/colors.css.ts',
    from: "  RailTile: '#262626',",
    to: "  RailTile: '#272626',",
    screen: 'home',
    says: /background-color: rgb\(38, 38, 38\) → rgb\(39, 38, 38\)/,
    kinds: ['style'],
    where: { theme: 'dark' },
  },
  {
    what: 'the senders of messages a little lighter in weight',
    file: 'src/app/components/message/layout/layout.css.ts',
    from: '  fontWeight: 550,',
    to: '  fontWeight: 540,',
    screen: 'room',
    says: /font-weight: 550 → 540/,
    kinds: ['style', 'place'],
  },
  {
    what: 'another accessible name for a button without text',
    file: 'src/app/features/room/RoomInputAddButton.tsx',
    from: 'aria-label="Attach"',
    to: 'aria-label="Attach files"',
    // The composer stands beside the thread too, without steps that press it.
    screen: 'thread',
    says: /name: “Attach” → “Attach files”/,
    kinds: ['name'],
  },
  {
    what: 'another text on a button',
    file: 'src/app/components/find-room-bar/FindRoomBar.tsx',
    from: '          Find a room\n',
    to: '          Find any room\n',
    screen: 'invites',
    says: /“Find a room” → “Find any room”/,
    kinds: ['text', 'name', 'place'],
  },
  {
    what: 'no hover on the rows of the room list',
    file: 'src/app/components/nav/styles.css.ts',
    from: "    '&:hover, &:focus-visible': {",
    to: "    '&:focus-visible': {",
    screen: 'home',
    says: /background-color/,
    kinds: ['style', 'gone'],
    where: { state: 'all hovered' },
  },
  {
    what: 'no focus ring on the rows of the room list',
    file: 'src/app/components/nav/styles.css.ts',
    from: '      outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}`,\n      outlineOffset',
    to: '      outline: `0 solid ${color.Other.FocusRing}`,\n      outlineOffset',
    screen: 'home',
    says: /outline/,
    kinds: ['style', 'gone'],
  },
  {
    what: 'stretched pictures in the gallery, which no element tells',
    file: 'src/app/components/image-viewer/ImageViewer.css.ts',
    from: "    objectFit: 'cover',",
    to: "    objectFit: 'fill',",
    screen: 'picture-viewer',
    says: /is drawn differently/,
    kinds: ['drawn'],
  },
];

/** Has the browser draw the edges of every letter a shade darker, in the same place. */
const HEAVIER_LETTERS = '\n* { -webkit-text-stroke-width: 0.05px; }\n';

const inWords = (groups) => groups.map(({ words }) => `    ${words}`).join('\n');

/** Builds the copy of the app with one file changed, and puts the file back. */
const buildChanged = async (stage, name, change) => {
  const file = path.join(stage, name);
  const text = fs.readFileSync(file, 'utf8');
  fs.writeFileSync(file, change(text));
  try {
    return await buildCopy(stage, 'changed');
  } finally {
    fs.writeFileSync(file, text);
  }
};

const provesSame = async (folder, browser) => {
  const plan = planScreens();
  for (let run = 1; run <= RUNS; run += 1) {
    const began = Date.now();
    // eslint-disable-next-line no-await-in-loop
    const result = await compareBuilds({ before: folder, after: folder }, plan, { browser });
    const groups = groupDifferences(result.found);
    assert.equal(groups.length, 0, `run ${run} found differences:\n${inWords(groups)}`);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.problems, []);
    const seconds = Math.round((Date.now() - began) / 1000);
    console.log(`same build, run ${run}: no difference in ${result.shots} pictures, ${seconds} s`);
  }
};

const provesChanges = async (stage, unchanged, browser) => {
  const missed = [];
  for (const [index, change] of CHANGES.entries()) {
    // eslint-disable-next-line no-await-in-loop
    const changed = await buildChanged(stage, change.file, (text) => {
      assert.equal(text.split(change.from).length, 2, `${change.file} has “${change.from}” once`);
      return text.replace(change.from, () => change.to);
    });
    // eslint-disable-next-line no-await-in-loop
    const { found, failures } = await compareBuilds(
      { before: unchanged, after: changed },
      planScreens([change.screen], [1440]),
      { browser }
    );
    const groups = groupDifferences(found);
    const told = groups.find(({ words }) => change.says.test(words));
    const { state, theme } = change.where ?? {};
    const other = groups.filter(
      ({ kind, places }) =>
        !change.kinds.includes(kind) ||
        places.some(
          (place) =>
            (state !== undefined && place.state !== state) || (theme && place.theme !== theme)
        )
    );
    const good = told && other.length === 0 && failures.length === 0;
    console.log(`${good ? 'found' : 'WRONG'} ${index + 1}: ${change.what}`);
    if (told) console.log(`    ${told.words}`);
    if (!good) {
      missed.push(change.what);
      console.log(`  all that was said:\n${inWords(groups)}`);
    }
  }
  assert.deepEqual(missed, [], 'every change is found, and nothing else');
};

const provesLetters = async (stage, unchanged, browser) => {
  const heavier = await buildChanged(stage, 'src/index.css', (text) => `${text}${HEAVIER_LETTERS}`);
  const { found, redrawn, shots } = await compareBuilds(
    { before: unchanged, after: heavier },
    planScreens(['room', 'home', 'sign-in', 'settings']),
    { browser }
  );
  assert.ok(redrawn > shots / 4, 'the letters were drawn differently');
  const groups = groupDifferences(found);
  assert.equal(groups.length, 0, `letters alone were told:\n${inWords(groups)}`);
  console.log(`letters drawn differently in ${redrawn} of ${shots / 2} pictures: no difference`);
};

const main = async () => {
  const parts = process.argv.slice(2);
  const wants = (part) => parts.length === 0 || parts.includes(part);
  const browser = await findBrowser(process.env.SCREENS_BROWSER);
  const stage = await copyApp(WEB, 'proof', console.log);
  const unchanged = await buildCopy(stage, 'unchanged');
  if (wants('changes')) await provesChanges(stage, unchanged, browser);
  if (wants('letters')) await provesLetters(stage, unchanged, browser);
  if (wants('same')) await provesSame(unchanged, browser);
  fs.rmSync(stage, { recursive: true, force: true });
};

await main();
