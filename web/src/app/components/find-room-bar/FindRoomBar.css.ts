import { style } from '@vanilla-extract/css';
import { color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

const touch = '(pointer: coarse)';

// The strip under the list's header: the header's hairline moves below it,
// so header and bar read as one block above the list.
export const Row = style({
  flexShrink: 0,
  padding: `0 ${config.space.S200} ${config.space.S200}`,
  position: 'relative',
  zIndex: 1,
  borderBottom: `1px solid ${diracColor.HeaderLine}`,
  boxShadow: diracColor.HeaderShadow,
});

export const Bar = style({
  width: '100%',
  height: toRem(32),
  display: 'flex',
  alignItems: 'center',
  gap: config.space.S200,
  padding: `0 ${config.space.S200} 0 ${config.space.S300}`,
  border: 'none',
  borderRadius: config.radii.R300,
  backgroundColor: color.SurfaceVariant.Container,
  color: color.SurfaceVariant.OnContainer,
  cursor: 'pointer',
  font: 'inherit',
  textAlign: 'left',
  selectors: {
    '&:hover': { backgroundColor: color.SurfaceVariant.ContainerHover },
    '&:active, &[aria-expanded=true]': {
      backgroundColor: color.SurfaceVariant.ContainerActive,
    },
    '&:focus-visible': {
      outline: `${config.borderWidth.B600} solid ${color.Primary.Main}`,
      outlineOffset: toRem(-2),
    },
  },
  '@media': {
    // A finger gets 36 px of bar and the row's padding: one slim row.
    [touch]: { height: toRem(36) },
  },
});

export const Glyph = style({
  flexShrink: 0,
  opacity: 0.7,
});

export const Label = style({
  flexGrow: 1,
  minWidth: 0,
  opacity: 0.75,
});

// The shortcut, only where there is a keyboard to press it.
export const Hint = style({
  flexShrink: 0,
  display: 'none',
  padding: `0 ${toRem(5)}`,
  borderRadius: config.radii.R300,
  border: `1px solid ${color.SurfaceVariant.ContainerLine}`,
  fontFamily: 'inherit',
  fontSize: toRem(11),
  lineHeight: toRem(18),
  opacity: 0.7,
  '@media': {
    '(hover: hover) and (pointer: fine), (any-hover: hover) and (any-pointer: fine)': {
      display: 'block',
    },
  },
});
