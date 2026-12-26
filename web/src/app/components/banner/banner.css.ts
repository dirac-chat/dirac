import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** Where the person's picture will cover the banner. */
export const Person = style({
  position: 'absolute',
  // As on the card: 84 of its 340 pixels, 30 of them over the banner.
  left: `${(14 / 340) * 100}%`,
  top: `${(1 - 30 / (340 / 3)) * 100}%`,
  width: `${(84 / 340) * 100}%`,
  height: 'auto',
  aspectRatio: '1',
  borderRadius: '25%',
  overflow: 'hidden',
  boxShadow: `0 0 0 ${toRem(4)} ${color.Surface.Container}`,
});
export const Initial = style({ fontSize: toRem(25), fontWeight: config.fontWeight.W600 });
