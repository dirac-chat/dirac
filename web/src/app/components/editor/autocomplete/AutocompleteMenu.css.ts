import { style } from '@vanilla-extract/css';
import { DefaultReset, config } from 'folds';
import { shownHeight } from '../../../styles/shownHeight';

/** Takes no room itself, so that nothing moves as the list comes and goes. */
export const Frame = style([DefaultReset, { position: 'relative' }]);

export const Suggestions = style({
  position: 'absolute',
  insetInline: 0,
  bottom: config.space.S200,
  zIndex: config.zIndex.Max,
  display: 'flex',
  flexDirection: 'column',
  maxHeight: shownHeight(30),
});
export const Head = style({ padding: `0 ${config.space.S300}` });
export const Rows = style({ padding: config.space.S200 });
