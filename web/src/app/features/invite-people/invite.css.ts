import { globalStyle, style } from '@vanilla-extract/css';
import { color, toRem } from 'folds';

/** The height of the box with a few people in it: it does not grow and shrink as one types. */
export const Frame = style({ height: toRem(636) });
/** Whereto one invites. */
export const To = style({ display: 'flex', whiteSpace: 'pre' });
export const Middle = style({ padding: `${toRem(16)} ${toRem(20)} ${toRem(12)}` });
export const Foot = style({ display: 'flex', flexDirection: 'column', gap: toRem(10) });
export const Reason = style({ flexShrink: 0 });
// Nothing stands before its words.
globalStyle(`${Reason} > input`, { marginLeft: toRem(-12), paddingLeft: toRem(12) });

export const Outcomes = style({
  listStyle: 'none',
  margin: 0,
  padding: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(8),
  maxHeight: toRem(180),
  overflowY: 'auto',
});
export const Outcome = style({
  display: 'flex',
  gap: toRem(8),
  color: color.Success.Main,
  selectors: { '&[data-failed=true]': { color: color.Critical.Main } },
});
export const OutcomeWords = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(4),
  overflowWrap: 'anywhere',
  selectors: { '[data-failed=false] > &': { color: color.Surface.OnContainer } },
});
