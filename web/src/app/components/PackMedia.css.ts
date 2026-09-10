import { style } from '@vanilla-extract/css';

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
