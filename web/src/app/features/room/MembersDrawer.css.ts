import { style, styleVariants } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { showingWhatRunsOn } from '../../styles/runningOn';

export const MembersDrawer = style({
  width: toRem(266),
  paddingBottom: 'var(--column-inset-bottom, 0px)',
});

export const MembersDrawerHeader = style({
  flexShrink: 0,
  padding: `0 ${config.space.S200} 0 ${config.space.S300}`,
  borderBottomWidth: config.borderWidth.B300,
});

export const MemberDrawerContentBase = style({
  position: 'relative',
  overflow: 'hidden',
  selectors: showingWhatRunsOn,
});

export const MemberDrawerContent = style({
  padding: `${config.space.S200} 0`,
});

/**
 * How many were found, as strong as a chosen chip without being one. The
 * element's name puts it over the chip's own color and under its hover.
 */
export const MembersFound = styleVariants(
  { Success: color.Success.ContainerActive, Critical: color.Critical.ContainerActive },
  (backgroundColor) => ({ selectors: { 'button&': { backgroundColor } } })
);

export const DrawerGroup = style({
  paddingLeft: config.space.S200,
});

export const MembersGroup = style({
  paddingLeft: config.space.S200,
});
export const MembersGroupLabel = style({
  padding: config.space.S200,
  selectors: {
    // Not `:first-child`: once the first is scrolled away and not rendered, the
    // next would lose its space, move all below it and stop a scroll in WebKit.
    '&:not([data-index="0"])': {
      paddingTop: config.space.S500,
    },
  },
});

export const DrawerVirtualItem = style({
  position: 'absolute',
  top: 0,
  left: 0,
  width: '100%',
});
