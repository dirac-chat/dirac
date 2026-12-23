import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { GROUP_HEADING, LINE, LINE_DISTANCE } from '../../styles/listMeasure';
import { faint, hairline } from '../preferences/tints';
import { wide } from '../preferences/width.css';

const measure = toRem(LINE_DISTANCE);
/** How far a row's highlight reaches beyond the column. */
const beyond = toRem(10);
const line = `1px solid ${hairline}`;

export const Under = style({ flex: '1 1 0', minHeight: 0 });

// The scroll area keeps a strip free at its right, about as wide as the
// padding: on a narrow page only the left has one of its own.
export const Body = style({
  padding: `0 0 ${toRem(72)} ${config.space.S400}`,
  '@container': { [wide]: { paddingLeft: toRem(40), maxWidth: toRem(940) } },
});

export const Group = style({ paddingTop: measure });
export const Heading = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(8),
  height: toRem(GROUP_HEADING + LINE),
  borderBottom: line,
});
export const HeadingName = style({
  fontSize: toRem(16),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W600,
});

export const List = style({ listStyle: 'none', margin: 0, padding: 0 });
export const Line = style({ borderBottom: line });

const pressed = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  width: '100%',
  padding: `${measure} 0`,
  textAlign: 'left',
  cursor: 'pointer',
  outline: 'none',
  selectors: {
    '&::before': {
      content: '',
      position: 'absolute',
      inset: `0 -${beyond}`,
      borderRadius: config.radii.R400,
      pointerEvents: 'none',
    },
    '&:focus-visible::before': {
      outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}`,
      outlineOffset: toRem(-2),
    },
  },
  '@media': {
    // A tap leaves a hover behind it.
    '(hover: hover)': { selectors: { '&:hover::before': { backgroundColor: faint } } },
  },
});
export const LineOpen = style([pressed, { gap: measure }]);
export const LineWords = style({
  flex: '1 1 0',
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(1),
});
export const LineName = style({
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W500,
  selectors: { '[data-unread=true] &': { fontWeight: config.fontWeight.W700 } },
});
export const LineEnd = style({
  flexShrink: 0,
  alignSelf: 'stretch',
  display: 'flex',
  flexDirection: 'column',
  alignItems: 'flex-end',
  justifyContent: 'center',
  gap: toRem(4),
  whiteSpace: 'nowrap',
});
export const LineBadge = style({
  display: 'flex',
  alignItems: 'center',
  minHeight: toRem(16),
});
export const More = style({ paddingTop: measure });

export const Welcome = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(20),
  padding: `${toRem(28)} 0 ${toRem(20)}`,
});
export const WelcomeWords = style({ minWidth: 0 });
export const Way = style([
  pressed,
  { gap: toRem(14), minHeight: toRem(55), paddingLeft: toRem(4), paddingRight: toRem(4) },
]);
export const WayIcon = style({ flexShrink: 0, width: toRem(22), height: toRem(22) });
export const WayName = style({
  fontSize: toRem(15),
  lineHeight: toRem(22),
  fontWeight: config.fontWeight.W500,
});
