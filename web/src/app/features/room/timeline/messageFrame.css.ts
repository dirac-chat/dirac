import { globalStyle, style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';
import { NARROW_PAGE } from '../../../utils/textScale';

/** What stands over the messages stands in it. */
export const Place = style([
  DefaultReset,
  {
    position: 'relative',
    display: 'flex',
    flexDirection: 'column',
    flexGrow: 1,
    minHeight: 0,
  },
]);

// The page keeps the place itself as rows come and go.
export const Scrolled = style({ overflowAnchor: 'none' });
/** Laid out from its lower end, where the scroll position begins then. */
export const FromBottom = style({ display: 'flex', flexDirection: 'column-reverse' });

// No scroll bar where a finger moves the messages, and where every pixel counts.
const NARROW_OR_TOUCHED = '(max-width: 750px), (hover: none), (pointer: coarse)';
globalStyle(`${Scrolled}`, {
  '@media': { [NARROW_OR_TOUCHED]: { scrollbarWidth: 'none' } },
});
globalStyle(`${Scrolled}::-webkit-scrollbar`, {
  '@media': { [NARROW_OR_TOUCHED]: { display: 'none' } },
});
globalStyle(`.${NARROW_PAGE} ${Scrolled}`, { scrollbarWidth: 'none' });
globalStyle(`.${NARROW_PAGE} ${Scrolled}::-webkit-scrollbar`, { display: 'none' });

/** As high as the view at least, with few messages at its lower end. */
export const Content = style([
  DefaultReset,
  {
    display: 'flex',
    flexDirection: 'column',
    flexShrink: 0,
    justifyContent: 'flex-end',
    minHeight: '100%',
    padding: `${config.space.S600} 0`,
  },
]);
