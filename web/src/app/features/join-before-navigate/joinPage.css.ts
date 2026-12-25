import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { LineClamp3 } from '../../styles/Text.css';

/** It holds the focus for a moment, for nobody to press. */
export const Address = style({ outline: 'none' });

export const Middle = style({
  display: 'flex',
  flexGrow: 1,
  minHeight: 0,
  overflowY: 'auto',
  padding: config.space.S200,
});

export const Card = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S300,
  boxSizing: 'border-box',
  width: '100%',
  maxWidth: toRem(364),
  // In the middle as long as there is room, and never cut above.
  margin: 'auto',
  padding: config.space.S500,
  borderRadius: config.radii.R500,
  color: color.SurfaceVariant.OnContainer,
  backgroundColor: color.SurfaceVariant.Container,
});

export const Top = style({ display: 'flex', justifyContent: 'space-between' });
export const Words = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
});
export const Members = style({
  display: 'flex',
  alignItems: 'flex-start',
  gap: config.space.S100,
});

export const Topic = style([
  LineClamp3,
  {
    minHeight: `calc(3 * ${config.lineHeight.T200})`,
    overflowWrap: 'anywhere',
    cursor: 'pointer',
    ':hover': { textDecoration: 'underline' },
  },
]);

/** Its buttons in equal parts. */
export const Acts = style({
  display: 'grid',
  gridAutoFlow: 'column',
  gridAutoColumns: 'minmax(0, 1fr)',
  gap: config.space.S200,
});

export const ErrorBox = style({
  display: 'flex',
  flexDirection: 'column',
  padding: config.space.S400,
});
export const Reason = style({
  margin: `${config.space.S100} 0 ${config.space.S400}`,
  color: color.Critical.Main,
});
