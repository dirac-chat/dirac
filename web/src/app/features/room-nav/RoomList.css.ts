import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { SECTION_GAP } from '../../components/nav/styles.css';

export const Sections = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(SECTION_GAP),
});

/** How much further the rooms of one space stand from those of the space before. */
export const SPACE_GAP = 4;
export const Apart = style({ marginTop: toRem(SPACE_GAP) });

export const Rows = style({ position: 'relative' });

/** What an empty list says and offers. */
export const Empty = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S400,
  padding: config.space.S500,
  textAlign: 'center',
});

export const EmptyWords = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
});

export const EmptyWays = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
});
