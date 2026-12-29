import { style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { NARROW_PAGE } from '../../../utils/textScale';
import { hairline } from '../tints';

export const Strip = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: config.space.S300,
  padding: `${config.space.S200} 0`,
});

/** One picture of a pack, whole in its square. */
export const Face = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  flexShrink: 0,
  overflow: 'hidden',
  borderRadius: config.radii.R400,
});
export const Empty = style([Face, { boxShadow: `inset 0 0 0 1px ${hairline}` }]);

/** Something that goes with the next save. */
export const Going = style({ opacity: 0.45 });

export const Fields = style({
  display: 'grid',
  gridTemplateColumns: 'minmax(0, max-content) minmax(0, 1fr)',
  alignItems: 'center',
  gap: `${config.space.S200} ${config.space.S400}`,
  padding: `${config.space.S200} 0 ${config.space.S200} ${toRem(60)}`,
  '@media': {
    'screen and (max-width: 750px)': { gridTemplateColumns: 'minmax(0, 1fr)', paddingLeft: 0 },
  },
  selectors: { [`.${NARROW_PAGE} &`]: { gridTemplateColumns: 'minmax(0, 1fr)', paddingLeft: 0 } },
});
