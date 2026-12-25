import { globalStyle, style } from '@vanilla-extract/css';

export const Slot = style({
  position: 'relative',
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  verticalAlign: 'middle',
  minWidth: '1em',
  minHeight: '1em',
  maxWidth: '100%',
});
/**
 * Part of a button or a link: a press is on this element, not on what it shows.
 * Browsers make no click of a press on something that was replaced before it
 * ended, as the placeholder is when the picture comes.
 */
export const Part = style({});
globalStyle(`:is(button, a) ${Part} > *`, { pointerEvents: 'none' });

export const Placeholder = style({
  border: 0,
  padding: 0,
  background: 'transparent',
  color: 'inherit',
  fontFamily: 'inherit',
  display: 'inline-block',
  overflow: 'hidden',
  textOverflow: 'ellipsis',
  whiteSpace: 'nowrap',
  maxWidth: '8em',
  fontSize: '0.8em',
  cursor: 'pointer',
});
