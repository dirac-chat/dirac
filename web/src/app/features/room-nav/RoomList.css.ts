import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { SECTION_GAP } from '../../components/nav/styles.css';

export const Sections = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(SECTION_GAP),
});

export const Rows = style({ position: 'relative' });

/** What an empty list says and offers. */
export const Empty = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: `${config.space.S500} ${config.space.S200}`,
  textAlign: 'center',
});
