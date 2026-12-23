import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

// A topic: cut after a line or two, with a word that opens the rest.
export const Topic = style({ display: 'flex', minWidth: 0 });
export const TopicText = style({
  flex: '1 1 0',
  minWidth: 0,
  opacity: config.opacity.P300,
  overflowWrap: 'anywhere',
  whiteSpace: 'pre-wrap',
  selectors: {
    '&[data-cut="1"], &[data-cut="2"]': {
      display: '-webkit-box',
      WebkitBoxOrient: 'vertical',
      overflow: 'hidden',
      whiteSpace: 'normal',
    },
    '&[data-cut="1"]': { WebkitLineClamp: 1, wordBreak: 'break-all' },
    '&[data-cut="2"]': { WebkitLineClamp: 2 },
  },
});
export const More = style({
  display: 'flex',
  position: 'relative',
  zIndex: 1,
  flexShrink: 0,
  alignSelf: 'flex-end',
  marginLeft: toRem(10),
  cursor: 'pointer',
  color: diracColor.Link,
  borderRadius: toRem(4),
  selectors: {
    '&:hover': { textDecoration: 'underline' },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
    '&::before': { content: '', position: 'absolute', inset: `${toRem(-13)} ${toRem(-10)}` },
  },
});
globalStyle(`${TopicText} a`, { position: 'relative', zIndex: 1 });
