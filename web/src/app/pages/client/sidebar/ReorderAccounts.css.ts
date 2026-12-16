import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';

export const Sheet = style({
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S200,
  padding: `${config.space.S100} ${config.space.S200} ${config.space.S400}`,
});

export const Title = style({
  padding: `0 ${config.space.S200}`,
});

export const List = style({
  position: 'relative',
  maxHeight: '60dvh',
  overflowY: 'auto',
  overscrollBehavior: 'contain',
  display: 'flex',
  flexDirection: 'column',
  gap: config.space.S100,
});

export const Row = style({
  position: 'relative',
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S300,
  minHeight: toRem(60),
  padding: `${config.space.S200} ${config.space.S100} ${config.space.S200} ${config.space.S300}`,
  borderRadius: config.radii.R400,
  backgroundColor: color.Surface.Container,
  transition: 'transform 150ms cubic-bezier(0, 0, 0.2, 1)',
  selectors: {
    '&[data-dragging=true]': {
      zIndex: 1,
      transition: 'none',
      backgroundColor: color.Surface.ContainerHover,
      boxShadow: config.shadow.E300,
    },
  },
  '@media': {
    '(prefers-reduced-motion: reduce)': {
      transition: 'none',
    },
  },
});

export const Picture = style({
  position: 'relative',
  flexShrink: 0,
});

export const Names = style({
  flexGrow: 1,
  minWidth: 0,
  display: 'flex',
  flexDirection: 'column',
});

export const Handle = style({
  flexShrink: 0,
  width: toRem(48),
  height: toRem(48),
  display: 'flex',
  alignItems: 'center',
  justifyContent: 'center',
  padding: 0,
  border: 'none',
  borderRadius: config.radii.R400,
  background: 'none',
  color: color.Surface.OnContainer,
  // The finger on the handle drags at once; the rest of the row scrolls.
  touchAction: 'none',
  cursor: 'grab',
  selectors: {
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
    },
  },
});

export const Failure = style({
  padding: `0 ${config.space.S200}`,
  color: color.Critical.Main,
});
