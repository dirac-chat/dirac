import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';
import { squeezed } from './width.css';

const coarse = '(pointer: coarse)';

export const Search = style({
  flexShrink: 0,
  padding: `0 ${config.space.S200} ${config.space.S200}`,
  position: 'relative',
  zIndex: 1,
  borderBottom: `1px solid ${diracColor.HeaderLine}`,
  boxShadow: diracColor.HeaderShadow,
});
export const SearchField = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  height: toRem(32),
  padding: `0 ${config.space.S100} 0 ${config.space.S300}`,
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  ':focus-within': { outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}` },
  '@media': { [coarse]: { height: toRem(38) } },
});
export const SearchInput = style({
  flexGrow: 1,
  minWidth: 0,
  background: 'none',
  border: 'none',
  outline: 'none',
  color: 'inherit',
  font: 'inherit',
  fontSize: toRem(14),
  '::placeholder': { color: 'inherit', opacity: 0.62 },
  '@media': { [coarse]: { fontSize: toRem(16) } },
});

export const Menu = style({
  padding: `${config.space.S200} 0 ${config.space.S500} ${config.space.S200}`,
});
// The entries outside the account's group, in line with those in it.
export const Entries = style({ padding: `0 ${toRem(4)}` });
export const MenuHead = style({
  padding: `${toRem(18)} ${config.space.S200} ${toRem(6)}`,
  opacity: config.opacity.P300,
  fontWeight: config.fontWeight.W600,
  textTransform: 'uppercase',
  letterSpacing: '0.02em',
  selectors: { '&[data-first=true]': { paddingTop: toRem(8) } },
});
export const Item = style({
  '@media': { [coarse]: { minHeight: toRem(44) } },
  selectors: {
    // On its own color and on the account's group.
    '&[aria-selected=false]:not(:hover)': { backgroundColor: 'transparent' },
    '&:focus-visible': {
      outline: `2px solid ${color.Other.FocusRing}`,
      outlineOffset: toRem(-2),
    },
  },
});
export const ItemInner = style({
  display: 'flex',
  alignItems: 'center',
  gap: toRem(10),
  width: '100%',
  minHeight: 'inherit',
  padding: `0 ${config.space.S200}`,
  textAlign: 'left',
  cursor: 'pointer',
  outline: 'none',
});
export const ItemIcon = style({ opacity: 0.8, flexShrink: 0 });
export const ItemChevron = style({ opacity: 0.4, flexShrink: 0, marginLeft: 'auto' });

// The account the pages under it belong to: the same lifted group as on the
// rail, with every account's picture in a row at its top.
export const Group = style({
  margin: `${toRem(4)} 0 ${toRem(4)}`,
  padding: toRem(4),
  borderRadius: toRem(14),
  backgroundColor: diracColor.RailGroup,
  boxShadow: `inset 0 0 0 1px ${diracColor.RailGroupLine}`,
});
export const Accounts = style({
  display: 'flex',
  flexWrap: 'wrap',
  gap: toRem(6),
  padding: `${toRem(6)} ${toRem(6)} ${toRem(2)}`,
});
export const AccountButton = style({
  position: 'relative',
  padding: toRem(3),
  borderRadius: toRem(12),
  cursor: 'pointer',
  opacity: 0.62,
  selectors: {
    '&:hover': { opacity: 1 },
    '&[aria-checked=true]': {
      opacity: 1,
      boxShadow: `inset 0 0 0 ${toRem(2)} ${diracColor.RailMarker}`,
    },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});
export const AccountName = style({
  padding: `${toRem(6)} ${toRem(8)} ${toRem(8)}`,
  minWidth: 0,
});

export const Header = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  width: '100%',
  minWidth: 0,
});
// With large letters on a phone whose the page is stands under the page's
// name: beside it one letter was left of "Everyone" and "Only you".
export const PhoneTop = style({
  '@container': { [squeezed]: { height: 'auto', minHeight: toRem(54), flexShrink: 0 } },
});
globalStyle(`${PhoneTop} > ${Header}`, { '@container': { [squeezed]: { flexWrap: 'wrap' } } });
// The page's name takes what it needs. Whose the page is gets the rest, up to
// its own width: were it to shrink instead, the name would lose a fraction of
// a pixel to it, and Firefox cuts a name for that.
export const PageName = style({ minWidth: 0, marginRight: 'auto' });
// The rest of the line with the way back.
globalStyle(`${PhoneTop} ${PageName}`, {
  '@container': { [squeezed]: { flex: `1 1 calc(100% - ${toRem(56)})` } },
});
export const Whose = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(7),
  flex: `1 0 ${toRem(56)}`,
  minWidth: 0,
  maxWidth: 'max-content',
  height: toRem(30),
  padding: `0 ${toRem(10)} 0 ${toRem(5)}`,
  borderRadius: toRem(9),
  backgroundColor: color.SurfaceVariant.Container,
  selectors: {
    'button&': { cursor: 'pointer' },
    'button&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover },
    'button&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});
globalStyle(`${PhoneTop} ${Whose}`, {
  '@container': {
    [squeezed]: { flex: '0 1 auto', margin: `0 0 ${toRem(8)} ${toRem(12)}`, maxWidth: '90%' },
  },
});
export const Stack = style({ display: 'inline-flex' });
export const Stacked = style({
  borderRadius: toRem(7),
  boxShadow: `0 0 0 2px ${color.SurfaceVariant.Container}`,
  selectors: { '& + &': { marginLeft: toRem(-7) } },
});

export const Back = style({
  display: 'inline-flex',
  alignItems: 'center',
  gap: toRem(4),
  marginTop: toRem(14),
  marginLeft: toRem(-6),
  padding: `${toRem(4)} ${toRem(8)} ${toRem(4)} ${toRem(4)}`,
  borderRadius: toRem(7),
  cursor: 'pointer',
  opacity: 0.8,
  ':hover': { opacity: 1, backgroundColor: color.SurfaceVariant.Container },
});

export const ResultName = style({ display: 'block', fontWeight: config.fontWeight.W500 });
export const Result = style({
  display: 'block',
  width: '100%',
  textAlign: 'left',
  padding: `${toRem(8)} ${toRem(10)}`,
  borderRadius: toRem(6),
  cursor: 'pointer',
  selectors: {
    '&:hover, &[data-first=true]': { backgroundColor: color.Background.ContainerHover },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}` },
  },
});
export const ResultMark = style({
  backgroundColor: 'transparent',
  color: 'inherit',
  textDecoration: 'underline',
  textDecorationThickness: toRem(2),
  textUnderlineOffset: toRem(3),
  textDecorationColor: 'var(--dirac-accent)',
});
