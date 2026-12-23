import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { darkTheme, lightTheme, toRem } from 'folds';
import { AvatarBase } from '../components/message/layout/layout.css';
import { UserAvatarContainer } from '../features/person-card/card.css';
import {
  GARLAND_HEIGHT,
  GARLAND_WIDTH,
  HAT,
  HAT_BOX,
  driftBefore,
  driftBehind,
  garland,
  garlandShine,
  scene,
} from './christmasArt';

// The Christmas theme: everything of it hangs on one attribute of the root
// element (`state/christmas.ts`), so that turning it changes styles alone. It
// adds only backgrounds and pseudo elements that take no room and no pointer.
const on = ':root[data-christmas]';
const light = `${on}.${lightTheme}`;
const dark = `${on}.${darkTheme}`;
const still = '(prefers-reduced-motion: reduce)';

// --- Colors: pine green for the accent, and a rail with a touch of it. Red
// stays with the ornaments: as an accent it would read as an error.

globalStyle(light, {
  vars: {
    '--dirac-accent': '#1A6B45',
    '--dirac-rail': '#DBE6DF',
    '--dirac-tile': '#FCFEFD',
    '--dirac-tile-hover': '#F0F6F2',
    '--dirac-tile-selected': '#C9DACF',
    '--dirac-group': '#EBF2ED',
    '--dirac-group-line': '#BFD1C6',
  },
});
globalStyle(dark, {
  vars: {
    '--dirac-accent': '#1E7A50',
    '--dirac-rail': '#0D1812',
    '--dirac-tile': '#1D2B24',
    '--dirac-tile-hover': '#26372E',
    '--dirac-tile-selected': '#34493E',
    '--dirac-group': '#17241D',
    '--dirac-group-line': '#273A30',
  },
});

// --- Santa hats, worn by the pictures of people: on the frame around the
// picture, which cuts nothing off, and without the frame's size changing.

const hat = { content: '', position: 'absolute', pointerEvents: 'none' } as const;
/** The hat for a picture of `size` whose upper left corner is at `left`, `top` of its frame. */
const worn = (size: number, left = 0, top = 0) => ({
  ...hat,
  // For the browser suite, which looks for what cuts a hat.
  vars: { '--christmas-hat': 'worn' },
  left: toRem(left + (HAT_BOX.left * size) / 100),
  top: toRem(top + (HAT_BOX.top * size) / 100),
  width: toRem((HAT_BOX.width * size) / 100),
  height: toRem((HAT_BOX.height * size) / 100),
  backgroundImage: HAT,
  backgroundSize: '100% 100%',
});

globalStyle(`${on} ${AvatarBase}`, { position: 'relative' });
globalStyle(`${on} ${AvatarBase}::after`, worn(36, 0, 4));
// Smaller than the picture and lower on it: a card has little room above.
globalStyle(`${on} ${UserAvatarContainer}::after`, worn(62, 8, 5));

// --- A string of lights along the top of the lists and pages, in the strip
// their titles leave free: it lies over no message. Dialogs have none. It twinkles for a moment
// when it comes, then glows without moving.

export const Garland = style({});
const twinkle = keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.15 },
});
const string = {
  ...hat,
  top: 0,
  left: 0,
  right: 0,
  height: GARLAND_HEIGHT,
  backgroundSize: `${GARLAND_WIDTH}px ${GARLAND_HEIGHT}px`,
  backgroundRepeat: 'round no-repeat',
} as const;
// Weighs nothing, so that a header placed otherwise stays where it is.
globalStyle(`:where(${on} ${Garland})`, { position: 'relative' });
globalStyle(`${on} #root ${Garland}::before, ${on} #root ${Garland}::after`, string);
globalStyle(`${on} #root ${Garland}::after`, {
  animation: `${twinkle} 1400ms ease-in-out 2`,
  '@media': { [still]: { animation: 'none' } },
});
globalStyle(`${light} #root ${Garland}::before`, {
  backgroundImage: `${garland('#3F5A4B')}, ${garlandShine(0, 0.55)}`,
});
globalStyle(`${light} #root ${Garland}::after`, { backgroundImage: garlandShine(1, 0.55) });
globalStyle(`${dark} #root ${Garland}::before`, {
  backgroundImage: `${garland('#6D8577')}, ${garlandShine(0, 0.6)}`,
});
globalStyle(`${dark} #root ${Garland}::after`, { backgroundImage: garlandShine(1, 0.6) });

// --- The foot of the rail: the tree stands in snow, which goes down to the
// window's edge, under a phone's own bar too.

const below = 'var(--column-inset-bottom, var(--safe-area-bottom))';
const snow = (height: number) => ({
  ...hat,
  left: 0,
  right: 0,
  bottom: `calc(-1 * ${below})`,
  height: `calc(${toRem(height)} + ${below})`,
  backgroundSize: '100% 100%',
});
export const Snowed = style({
  selectors: {
    [`${on} &::before`]: snow(25),
    [`${on} &::after`]: snow(14),
    [`${light} &::before`]: { backgroundImage: driftBehind('#C3D6E1') },
    [`${light} &::after`]: { backgroundImage: driftBefore('#FFFFFF') },
    [`${dark} &::before`]: { backgroundImage: driftBehind('#7F96A3') },
    [`${dark} &::after`]: { backgroundImage: driftBefore('#DCE6EC') },
  },
});

// --- An empty page: a winter evening at its foot, and a hat on the logo.

const place = {
  backgroundPosition: 'bottom center',
  backgroundRepeat: 'no-repeat',
  backgroundSize: `max(100%, ${toRem(900)}) auto`,
} as const;
export const WinterPage = style({
  selectors: {
    [`${light} &`]: {
      ...place,
      backgroundImage: scene({
        far: '#EAF1F5',
        near: '#DDE8EE',
        front: '#F1F6F8',
        tree: '#2C7A55',
        farTree: '#7FB09A',
        snow: '#D9E7EF',
        flake: '#D3E0E8',
        wall: '#7A5542',
        window: '#FFC857',
      }),
    },
    [`${dark} &`]: {
      ...place,
      backgroundImage: scene({
        far: '#262E33',
        near: '#313C43',
        front: '#3D4A52',
        tree: '#1F5A3F',
        farTree: '#23453A',
        snow: '#C9D6DD',
        flake: '#5C6A73',
        wall: '#694838',
        window: '#FFC857',
      }),
    },
  },
});
export const WinterLogo = style({
  display: 'inline-flex',
  position: 'relative',
  selectors: {
    // Its ring wears it; the logo is 56 px.
    [`${on} &::after`]: worn(24.8, 22.8, 7.2),
  },
});
