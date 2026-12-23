import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/** What a row says at its right, where its options stand once they show. */
export const Aside = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: config.space.S100,
});

/** The picture of a row that is held by it: it stands beside the link. */
export const Handle = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  paddingLeft: config.space.S200,
});
