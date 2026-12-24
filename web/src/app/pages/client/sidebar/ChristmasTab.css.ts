import { globalStyle, keyframes, style } from '@vanilla-extract/css';
import { lightTheme, toRem } from 'folds';

const still = '(prefers-reduced-motion: reduce)';
const moving = '(prefers-reduced-motion: no-preference)';

// Fixed under the scrolling accounts, so it takes its place from them alone
// and stands in the corner in a low window too.
export const Corner = style({
  position: 'relative',
  flexShrink: 0,
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'center',
  padding: `${toRem(4)} 0 ${toRem(6)}`,
});

/** Where the control of the snow hangs, over the tree: there before it is loaded. */
export const Above = style({ display: 'flex', minHeight: toRem(42), marginBottom: toRem(4) });

export const Tile = style({ display: 'flex', width: toRem(42), height: toRem(42) });

export const Tree = style({ display: 'block', width: '100%', height: '100%', overflow: 'visible' });

const part = { transformBox: 'fill-box', transformOrigin: '50% 100%' } as const;
export const Branches = style(part);
export const Star = style({ ...part, transformOrigin: '50% 55%' });
// The lights and the star's shine are there all the time and only shown.
export const Light = style({ opacity: 0 });
export const Shine = style({ ...part, transformOrigin: '50% 50%', opacity: 0 });
export const Rays = style({ ...part, transformOrigin: '50% 50%', opacity: 0 });

const pressed = `[aria-pressed=true]`;
globalStyle(`${pressed} ${Light}, ${pressed} ${Shine}`, { opacity: 1 });

const sway = keyframes({
  '0%, 100%': { transform: 'rotate(0deg)' },
  '14%': { transform: 'rotate(-9deg)' },
  '30%': { transform: 'rotate(7deg)' },
  '46%': { transform: 'rotate(-5deg)' },
  '62%': { transform: 'rotate(3deg)' },
  '80%': { transform: 'rotate(-1.5deg)' },
});
const hop = keyframes({
  '0%, 100%': { transform: 'scale(1) rotate(0deg)' },
  '35%': { transform: 'scale(1.5) rotate(38deg)' },
  '65%': { transform: 'scale(0.92) rotate(72deg)' },
});
const burst = keyframes({
  '0%': { transform: 'scale(0.3)', opacity: 0 },
  '35%': { opacity: 1 },
  '100%': { transform: 'scale(1.35)', opacity: 0 },
});
// They light up one after another, from the lowest up, and go out together.
const lightUp = keyframes({
  '0%, 100%': { opacity: 0 },
  '12%, 82%': { opacity: 1 },
});
const blink = keyframes({
  '0%, 100%': { opacity: 1 },
  '50%': { opacity: 0.2 },
});

// Once after the start, and whenever it is pointed at or has the focus.
const calls = [
  '[data-hello=true]',
  '[data-christmas-tab]:hover',
  '[data-christmas-tab]:focus-visible',
];
const each = (target: string, state = '') =>
  calls.map((call) => `${call}${state} ${target}`).join(', ');
const move = (selector: string, animation: string, more = {}) =>
  globalStyle(selector, { '@media': { [moving]: { animation, ...more } } });

move(each(Branches), `${sway} 1100ms ease-in-out`);
move(each(Star), `${hop} 700ms ease-out 250ms`);
move(each(Rays), `${burst} 750ms ease-out 350ms`);
move(each(Light, '[aria-pressed=false]'), `${lightUp} 2200ms ease-out both`, {
  animationDelay: 'calc(var(--turn) * 110ms)',
});
move(each(Shine, '[aria-pressed=false]'), `${lightUp} 1700ms ease-out 500ms both`);
move(each(Light, '[aria-pressed=true]'), `${blink} 550ms ease-in-out 2`, {
  animationDelay: 'calc(var(--turn) * 90ms)',
});

// --- The moment it is turned on: a flurry over the whole window, once.

export const Flurry = style({
  position: 'fixed',
  inset: 0,
  zIndex: 9999,
  overflow: 'hidden',
  pointerEvents: 'none',
  contain: 'strict',
  '@media': { [still]: { display: 'none' } },
});
const fall = keyframes({
  '0%': { transform: 'translate3d(0, -6vh, 0) rotate(0deg)', opacity: 0 },
  '8%': { opacity: 1 },
  '75%': { opacity: 1 },
  '100%': { transform: 'translate3d(var(--drift), 104vh, 0) rotate(var(--turn))', opacity: 0 },
});
export const Flake = style({
  position: 'absolute',
  top: 0,
  color: '#EAF3F9',
  animation: `${fall} linear both`,
  // White snow would not be seen on white pages.
  selectors: { [`:root.${lightTheme} &`]: { color: '#A9C8DD' } },
});
