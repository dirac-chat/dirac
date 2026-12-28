import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

/** The end of a menu's row that opens another menu: what is set, and the arrow. */
export const Opens = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S100,
  opacity: config.opacity.P300,
});

export const Through = style({ pointerEvents: 'none' });
const column = { display: 'flex', flexDirection: 'column' } as const;
/** What an option does stands outside the menu: that scrolls, not the box around both. */
export const Reachable = style({
  ...column,
  pointerEvents: 'auto',
  selectors: { '&&': { overflow: 'visible' } },
});
export const Side = style({ ...column, position: 'relative', minHeight: 0 });
globalStyle(`${Side} > :first-child`, { minHeight: 0, overflowY: 'auto' });

export const Rows = style({
  display: 'flex',
  flexDirection: 'column',
  gap: toRem(2),
  padding: config.space.S100,
  minWidth: toRem(232),
});

export const Heading = style({ padding: `${toRem(6)} ${config.space.S200} ${toRem(4)}` });

export const Now = style({
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
});
/** The check mark's place, kept where nothing is chosen: the words beside it stay. */
export const Checked = style({ width: toRem(20), height: toRem(20), display: 'inline-flex' });

/** What the option under the pointer or the focus does. It takes no pointer itself. */
export const Does = style({
  position: 'absolute',
  width: toRem(248),
  padding: `${toRem(9)} ${toRem(12)}`,
  borderRadius: config.radii.R400,
  border: `${config.borderWidth.B300} solid ${color.Surface.ContainerLine}`,
  backgroundColor: color.Surface.Container,
  color: color.Surface.OnContainer,
  boxShadow: config.shadow.E200,
  pointerEvents: 'none',
  selectors: {
    '&[data-side=right]': { left: `calc(100% + ${toRem(5)})` },
    '&[data-side=left]': { right: `calc(100% + ${toRem(5)})` },
  },
});

/**
 * The same options on a page of their own, each with what it does. The icon
 * stands by the name, whatever the length of the explanation under it, and is
 * quieter than the name while the option does not hold.
 */
export const OptionIcon = style({
  alignSelf: 'flex-start',
  marginTop: toRem(1),
  selectors: {
    '&:not([data-on])': { opacity: config.opacity.P300 },
    '[data-off] > &': { opacity: config.opacity.Disabled },
  },
});
export const Group = style({ padding: `${toRem(6)} 0 ${toRem(4)}` });
export const GroupName = style({
  padding: `${toRem(12)} 0 ${toRem(2)}`,
  opacity: config.opacity.P300,
});
export const Option = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  width: '100%',
  padding: `${toRem(9)} 0`,
  textAlign: 'left',
  cursor: 'pointer',
  selectors: {
    '&:disabled': { opacity: config.opacity.Disabled, cursor: 'default' },
    '&:focus-visible': { outline: `2px solid ${color.Other.FocusRing}`, borderRadius: toRem(6) },
  },
});
export const OptionWords = style({
  flex: '1 1 0',
  display: 'flex',
  flexDirection: 'column',
  minWidth: 0,
});
