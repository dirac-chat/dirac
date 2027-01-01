import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/** The head of who reacted, and of a message's emojis. */
export const ViewerHead = style({
  flexShrink: 0,
  gap: config.space.S200,
  paddingLeft: config.space.S400,
  paddingRight: config.space.S300,
});
/** The head of who read. */
export const ReadersHead = ViewerHead;
