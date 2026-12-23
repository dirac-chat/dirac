import { GlobalStyleRule, globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';
import { ContainerColor } from '../../styles/ContainerColor.css';

/**
 * A look without a weight of its own: the class a page gives the part as well
 * wins in whatever order the two stylesheets are loaded.
 */
const yielding = (look: GlobalStyleRule) => {
  const name = style({});
  globalStyle(`:where(${name})`, look);
  return name;
};

/** A list or a page beside others, clear of the window's lower edge (WideLayout.css.ts). */
export const column = style({ paddingBottom: 'var(--column-inset-bottom, 0px)' });

export const nav = style([column, { width: toRem(256) }]);
export const narrowNav = style([column, { width: toRem(222) }]);

/** The room under the header of a list, all of which scrolls. */
export const navScroller = style({
  flex: '1 1 0px',
  height: 'auto',
});
globalStyle(`${navScroller} > div`, {
  minHeight: '100%',
  paddingTop: config.space.S200,
  paddingBottom: config.space.S700,
  paddingLeft: config.space.S200,
});

export const page = style([
  ContainerColor({ variant: 'Surface' }),
  column,
  // No wider than the room beside a list, whatever stands in it.
  { display: 'flex', flexDirection: 'column', flexGrow: 1, minWidth: 0, minHeight: 0 },
]);

export const header = style({
  display: 'flex',
  alignItems: 'center',
  flexShrink: 0,
  height: toRem(54),
  paddingRight: config.space.S200,
});
export const navHeader = style({
  paddingLeft: config.space.S300,
  color: color.Background.OnContainer,
});
export const pageHeader = style({
  paddingLeft: config.space.S400,
  color: color.Surface.OnContainer,
});
export const balancedPageHeader = style({
  paddingLeft: config.space.S200,
  color: color.Surface.OnContainer,
});

/** Sets a header off from what scrolls under it. */
export const outlinedHeader = style({
  position: 'relative',
  zIndex: 1,
  boxShadow: diracColor.HeaderShadow,
});

// The line yields to a header's own class, as the lobby's does.
globalStyle(`:where(${outlinedHeader})`, {
  borderBottom: `${config.borderWidth.B300} solid ${diracColor.HeaderLine}`,
});

export const content = yielding({
  padding: `${config.space.S400} 0 ${toRem(100)} ${config.space.S400}`,
});

export const contentCenter = yielding({
  width: '100%',
  maxWidth: toRem(964),
  margin: '0 auto',
});

export const heroSection = style({
  width: '100%',
  maxWidth: toRem(466),
  margin: '0 auto',
  padding: `${toRem(40)} 0`,
});
// A direction given as a prop is a class of Folds, and wins.
globalStyle(`:where(${heroSection})`, { flexDirection: 'column' });

/** One below the other at the full width, however wide a single word is. */
const rows = style({ display: 'grid', gridTemplateColumns: 'minmax(0, 1fr)' });
export const hero = style([rows, { rowGap: config.space.S400 }]);
export const heroIcon = style({ display: 'flex', justifyContent: 'center' });
export const heroWords = style([rows, { rowGap: config.space.S200 }]);

export const heroEmpty = style({
  minHeight: toRem(450),
  padding: config.space.S400,
  borderRadius: config.radii.R400,
});
