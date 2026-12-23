import { globalStyle, style } from '@vanilla-extract/css';
import { config, toRem } from 'folds';
import { LINE_DISTANCE } from '../../styles/listMeasure';
import { faint, hairline } from '../preferences/tints';
import { narrow, wide } from '../preferences/width.css';

export const Under = style({ flex: '1 1 0', minHeight: 0 });

// The scroll area keeps a strip free at its right, about as wide as the
// padding: on a narrow page only the left has one of its own.
export const Body = style({
  padding: `${toRem(20)} 0 ${toRem(72)} ${config.space.S400}`,
  '@container': { [wide]: { paddingLeft: toRem(40), width: toRem(648) } },
});

export const Card = style({
  marginTop: toRem(4),
  padding: `${toRem(14)} ${toRem(16)}`,
  borderRadius: toRem(10),
  backgroundColor: faint,
  outline: 'none',
});
export const Who = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(12),
  marginBottom: toRem(6),
});
export const WhoWords = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
});
export const WhoName = style({
  fontSize: toRem(16),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W600,
});
export const Acts = style({
  display: 'flex',
  justifyContent: 'flex-end',
  gap: toRem(10),
  marginTop: toRem(6),
});
// A phone's buttons share the whole line.
globalStyle(`${Acts} > button`, { '@container': { [narrow]: { flex: '1 1 0' } } });

export const Own = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  marginTop: toRem(28),
  paddingTop: toRem(LINE_DISTANCE),
  borderTop: `1px solid ${hairline}`,
});
export const OwnWords = style({ flex: '1 1 0', minWidth: 0 });
