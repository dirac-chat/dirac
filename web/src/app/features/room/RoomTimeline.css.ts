import { globalStyle, style } from '@vanilla-extract/css';
import { color } from 'folds';
import { NARROW_PAGE } from '../../utils/textScale';

export const TimelineScroll = style({});

globalStyle(`${TimelineScroll}`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      scrollbarWidth: 'none',
    },
  },
});

globalStyle(`${TimelineScroll}::-webkit-scrollbar`, {
  '@media': {
    '(max-width: 750px), (hover: none), (pointer: coarse)': {
      display: 'none',
    },
  },
});
globalStyle(`.${NARROW_PAGE} ${TimelineScroll}`, { scrollbarWidth: 'none' });
globalStyle(`.${NARROW_PAGE} ${TimelineScroll}::-webkit-scrollbar`, { display: 'none' });

export const TimelineHandoff = style({
  position: 'absolute',
  inset: 0,
  overflow: 'hidden',
  zIndex: 2,
  background: color.Surface.Container,
  selectors: { '&:empty': { display: 'none' } },
});
