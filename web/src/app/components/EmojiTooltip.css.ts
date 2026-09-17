import { style } from '@vanilla-extract/css';
import { toRem } from 'folds';

export const Tooltip = style({
  maxWidth: `min(${toRem(280)}, 100vw)`,
  paddingInline: toRem(6),
  gap: toRem(6),
});

export const Preview = style({
  maxWidth: toRem(48),
  height: toRem(48),
  lineHeight: 1,
  overflow: 'hidden',
});

export const Unicode = style({
  fontSize: toRem(40),
});

export const Image = style({
  width: 'auto',
  height: '100%',
  maxWidth: toRem(48),
  objectFit: 'contain',
});

export const Description = style({
  minWidth: 0,
  flex: 1,
  textAlign: 'center',
  wordBreak: 'break-word',
});
