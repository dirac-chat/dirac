import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';

export const Preview = style({
  padding: `${config.space.S200} ${config.space.S400} ${config.space.S400}`,
  flexShrink: 0,
  minWidth: 0,
  '@media': {
    '(max-height: 500px)': { flexDirection: 'row', justifyContent: 'center' },
  },
});

export const ImageSlot = style({
  width: toRem(80),
  height: toRem(80),
  fontSize: toRem(64),
  lineHeight: 1,
  overflow: 'hidden',
  flexShrink: 0,
  '@media': {
    '(max-height: 500px)': { width: toRem(48), height: toRem(48), fontSize: toRem(40) },
  },
});

export const Image = style({
  width: '100%',
  height: '100%',
  objectFit: 'contain',
});

export const Shortcode = style({
  maxWidth: '100%',
  overflowWrap: 'anywhere',
  textAlign: 'center',
});
