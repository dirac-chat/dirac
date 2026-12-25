import { style } from '@vanilla-extract/css';
import { config } from 'folds';

export const Square = style({
  display: 'block',
  width: '100%',
  containerType: 'inline-size',
  textAlign: 'center',
});

/** 18 px in the rail's 42 px pictures, and the same share of any other. */
export const Letter = style({
  display: 'block',
  // The first for a browser that does not know the other.
  fontSize: ['0.875rem', '43cqw'],
  lineHeight: 1.2,
  fontWeight: config.fontWeight.W600,
});
