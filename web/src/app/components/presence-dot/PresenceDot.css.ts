import { createVar, style, styleVariants } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

const RING = 3;
const size = createVar();
const behind = createVar();

/** The picture a dot stands on, in its lower right corner. */
export const Frame = style({ position: 'relative', display: 'inline-flex', flexShrink: 0 });

/** The dot with a ring in the color of what is behind the picture. */
export const Dot = style({
  position: 'absolute',
  zIndex: 1,
  boxSizing: 'content-box',
  width: size,
  height: size,
  border: `${toRem(RING)} solid ${behind}`,
  borderRadius: '50%',
  backgroundClip: 'padding-box',
  backgroundOrigin: 'padding-box',
  // Its colors stay in a contrast theme, which would leave nothing of it.
  forcedColorAdjust: 'none',
});

export const Size = styleVariants({
  Small: { vars: { [size]: toRem(8) }, right: toRem(-3.5), bottom: toRem(-3.5) },
  Large: { vars: { [size]: toRem(16) }, right: toRem(-5.5), bottom: toRem(-5.5) },
});

export const Behind = styleVariants({
  Background: { vars: { [behind]: color.Background.Container } },
  Surface: { vars: { [behind]: color.Surface.Container } },
});

// Each has a shape of its own besides its color: a full dot, a moon, a ring.
export const Shown = styleVariants({
  online: { backgroundColor: color.Success.Main },
  unavailable: {
    backgroundColor: color.Warning.Main,
    backgroundImage: `radial-gradient(circle at 22% 22%, ${behind} 45%, transparent 50%)`,
  },
  offline: {
    backgroundColor: `color-mix(in srgb, ${color.Secondary.Main} 60%, ${behind})`,
    backgroundImage: `radial-gradient(circle, ${behind} 34%, transparent 40%)`,
  },
});
