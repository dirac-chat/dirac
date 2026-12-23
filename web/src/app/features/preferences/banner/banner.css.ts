import { globalStyle, style } from '@vanilla-extract/css';
import { toRem } from 'folds';
import { diracColor } from '../../../../colors.css';
import { narrow, tight } from '../width.css';

/** The banner in its row: as high as the picture above it, on a phone the whole line. */
export const Face = style({
  position: 'relative',
  isolation: 'isolate',
  overflow: 'hidden',
  flexShrink: 0,
  width: toRem(192),
  aspectRatio: '3 / 1',
  borderRadius: toRem(10),
  background: `linear-gradient(100deg, color-mix(in oklab, currentColor 74%, black), color-mix(in oklab, currentColor 84%, white))`,
  '@container': {
    [tight]: { width: toRem(168) },
    [narrow]: { flexBasis: '100%', width: '100%' },
  },
  selectors: {
    '&::after': {
      content: '',
      position: 'absolute',
      inset: 0,
      borderRadius: 'inherit',
      boxShadow: `inset 0 0 0 1px ${diracColor.AvatarFrame}`,
    },
  },
});
// Its name is short, and the buttons stay on its line.
globalStyle(`${Face} + *`, { minWidth: toRem(64) });
export const Fill = style({
  position: 'absolute',
  inset: 0,
  width: '100%',
  height: '100%',
  objectFit: 'cover',
});
/**
 * The person's picture out of focus, for who has no banner. Past the edges, or
 * they would fade; drawn narrow and pulled wide, so that its colors run into
 * each other along the strip.
 */
export const Blurred = style({
  position: 'absolute',
  zIndex: -1,
  top: toRem(-48),
  left: toRem(-130),
  width: `calc((100% + ${toRem(260)}) / 3)`,
  height: `calc(100% + ${toRem(96)})`,
  maxWidth: 'none',
  transform: 'scaleX(3)',
  transformOrigin: '0 0',
  objectFit: 'fill',
  filter: `blur(${toRem(22)}) contrast(0.76) saturate(1.95)`,
});
