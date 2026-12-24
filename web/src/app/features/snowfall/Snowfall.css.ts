import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { darkTheme, lightTheme, toRem } from 'folds';

const moving = '(prefers-reduced-motion: no-preference)';
const light = `:root.${lightTheme}`;
const dark = `:root.${darkTheme}`;

// --- What the snow is drawn on. It takes no room, no pointer and no words,
// and lies over the color of what it is put into and under all else there.

const layer = {
  position: 'absolute',
  left: 0,
  top: 0,
  zIndex: -1,
  pointerEvents: 'none',
  userSelect: 'none',
  // Where the system sets the colors there is none.
  '@media': { '(forced-colors: active)': { display: 'none' } },
} as const;
const come = keyframes({ from: { opacity: 0 } });
/** In a part of the app that has just opened the snow comes in softly. */
export const Canvas = style({
  ...layer,
  display: 'block',
  '@media': { ...layer['@media'], [moving]: { animation: `${come} 500ms ease-out` } },
  selectors: { '&[hidden]': { display: 'none' } },
});
export const Sheet = style({ ...layer, overflow: 'visible' });
/** On a card, whose color would hide it. */
export const Upon = style({ zIndex: 0 });

// What is behind it goes no further back than what it was put into.
globalStyle('[data-snow-under], [data-snow-ground]', { isolation: 'isolate' });
// Snow moves with what it lies on; what has a place of its own keeps it.
globalStyle(':where([data-snow-beside])', { position: 'relative' });

// Weighs more than the color it has by itself, and less than one that says
// that it is pointed at, pressed or chosen.
globalStyle('html [data-snow-clear]', { backgroundColor: 'transparent' });

export const Heap = style({
  transition: 'opacity 500ms ease',
  '@media': { [moving]: { animation: `${come} 700ms ease-out` } },
  selectors: {
    // Words are over it now, and stay as easy to read.
    '&[data-dim]': { opacity: 0 },
  },
});
export const Back = style({});
export const Front = style({});
globalStyle(`${dark} ${Back}`, { fill: '#8DA5B5' });
globalStyle(`${dark} ${Front}`, { fill: '#EAF3F9' });
globalStyle(`${light} ${Back}`, { fill: '#B5CEDE' });
globalStyle(`${light} ${Front}`, { fill: '#E3EEF6' });

// --- The control: a crystal that hangs over the tree.

export const Tile = style({ display: 'flex', width: toRem(42), height: toRem(42) });
export const Crystal = style({
  display: 'block',
  width: '100%',
  height: '100%',
  overflow: 'visible',
});

const part = { transformBox: 'fill-box', transformOrigin: '50% 50%' } as const;
export const Arms = style({
  ...part,
  strokeLinecap: 'round',
  strokeLinejoin: 'round',
  fill: 'none',
  transition: 'opacity 260ms ease, stroke 260ms ease',
});
export const Glow = style({ ...part, opacity: 0, transition: 'opacity 260ms ease' });
export const Falling = style({ opacity: 0 });
globalStyle(`${dark} ${Arms}`, { stroke: '#8FA3B0' });
globalStyle(`${light} ${Arms}`, { stroke: '#7F97A6' });
globalStyle(`${dark} [aria-pressed=true] ${Arms}`, { stroke: '#D3ECFC' });
globalStyle(`${light} [aria-pressed=true] ${Arms}`, { stroke: '#3D93CB' });
globalStyle(`[aria-pressed=false] ${Arms}`, { opacity: 0.62 });
globalStyle(`[aria-pressed=true] ${Glow}`, { opacity: 1 });
globalStyle(`${dark} ${Falling}`, { fill: '#E4F3FD' });
globalStyle(`${light} ${Falling}`, { fill: '#5FA8D8' });

const drift = keyframes({
  from: { transform: 'translateY(-22px) rotate(-70deg)', opacity: 0 },
  '55%': { opacity: 1 },
  to: { transform: 'none' },
});
export const Arrives = style({
  '@media': { [moving]: { animation: `${drift} 900ms cubic-bezier(0.2, 0.7, 0.3, 1)` } },
});

const turn = keyframes({ to: { transform: 'rotate(60deg)' } });
const drop = keyframes({
  '0%': { transform: 'translate(0, 0)', opacity: 0 },
  '20%': { opacity: 1 },
  '100%': { transform: 'translate(var(--aside), 15px)', opacity: 0 },
});
const called = ['[data-snowfall-tab]:hover', '[data-snowfall-tab]:focus-visible'];
const each = (target: string, state = '') =>
  called.map((call) => `${call}${state} ${target}`).join(', ');
globalStyle(each(Arms), {
  '@media': { [moving]: { animation: `${turn} 1100ms cubic-bezier(0.35, 0, 0.25, 1)` } },
});
globalStyle(each(Falling, '[aria-pressed=true]'), {
  '@media': {
    [moving]: {
      animation: `${drop} 1300ms ease-in both`,
      animationDelay: 'calc(var(--turn) * 170ms)',
    },
  },
});
