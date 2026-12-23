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
});

export const Size = styleVariants({
  Small: { vars: { [size]: toRem(8) }, right: toRem(-3.5), bottom: toRem(-3.5) },
  Large: { vars: { [size]: toRem(16) }, right: toRem(-5.5), bottom: toRem(-5.5) },
});

export const Behind = styleVariants({
  Background: { vars: { [behind]: color.Background.Container } },
  Surface: { vars: { [behind]: color.Surface.Container } },
});

export const Shown = styleVariants({
  online: { backgroundColor: color.Success.Main },
  unavailable: { backgroundColor: color.Warning.Main },
  offline: { backgroundColor: color.Secondary.Container },
});
