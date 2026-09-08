import { globalStyle, style } from '@vanilla-extract/css';

export const Stage = style({ minHeight: 0, overflowY: 'auto', overscrollBehavior: 'contain' });

// Stages retain their desktop Dialog frame; mobile places their form directly
// in the full-screen authentication flow, with the step/exit bar below it.
globalStyle(`${Stage} > *`, {
  width: '100%',
  maxWidth: 'none',
  flexShrink: 0,
  border: 0,
  borderRadius: 0,
  boxShadow: 'none',
  backgroundColor: 'transparent',
});
