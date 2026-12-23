import { globalStyle, style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

/** A list or a page beside others, clear of the window's lower edge (WideLayout.css.ts). */
export const column = style({ paddingBottom: 'var(--column-inset-bottom, 0px)' });

export const nav = style([column, { width: toRem(256) }]);
export const narrowNav = style([column, { width: toRem(222) }]);

export const navContent = style({
  minHeight: '100%',
  padding: `${config.space.S200} 0 ${config.space.S700} ${config.space.S200}`,
});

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

export const content = style({});

// Without a weight of their own: the class a page gives its header or content
// wins in whatever order the two stylesheets are loaded.
globalStyle(`:where(${outlinedHeader})`, {
  borderBottom: `${config.borderWidth.B300} solid ${diracColor.HeaderLine}`,
});
globalStyle(`:where(${content})`, {
  padding: `${config.space.S400} 0 ${toRem(100)} ${config.space.S400}`,
});

export const contentCenter = style({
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

export const heroEmpty = style({
  minHeight: toRem(450),
  padding: config.space.S400,
  borderRadius: config.radii.R400,
});
