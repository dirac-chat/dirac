import { style } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { RadiiVariant, color, config, toRem } from 'folds';

export const UploadCard = recipe({
  base: {
    padding: config.space.S300,
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
    borderColor: color.SurfaceVariant.ContainerLine,
  },
  variants: {
    radii: RadiiVariant,
    outlined: {
      true: {
        borderStyle: 'solid',
        borderWidth: config.borderWidth.B300,
      },
    },
    compact: {
      true: {
        padding: config.space.S100,
      },
    },
  },
  defaultVariants: {
    radii: '400',
  },
});

export type UploadCardVariant = RecipeVariants<typeof UploadCard>;

export const UploadCardError = style({
  padding: `0 ${config.space.S100}`,
  color: color.Critical.Main,
});

// Wrapper around a reorderable card: hosts the drop-edge indicator (a line in
// the gap above or below the card) and dims the card while it is being dragged.
export const UploadCardReorderTarget = style({
  position: 'relative',
  selectors: {
    '&[data-dragging="true"]': {
      opacity: config.opacity.P300,
    },
    '&[data-drop-edge]::before': {
      content: '',
      position: 'absolute',
      left: 0,
      right: 0,
      height: toRem(2),
      borderRadius: toRem(1),
      backgroundColor: color.Primary.Main,
      zIndex: 1,
      pointerEvents: 'none',
    },
    // The board stacks cards with an S200 gap; center the line in it.
    '&[data-drop-edge="top"]::before': {
      top: `calc(-1 * ${config.space.S100} - ${toRem(1)})`,
    },
    '&[data-drop-edge="bottom"]::before': {
      bottom: `calc(-1 * ${config.space.S100} - ${toRem(1)})`,
    },
  },
});

// The send-order ordinal. A fixed circle centered by flex, so the digit sits on
// the icon's optical center instead of on the badge's text baseline.
export const UploadCardOrdinal = style({
  display: 'inline-flex',
  alignItems: 'center',
  justifyContent: 'center',
  minWidth: toRem(20),
  height: toRem(20),
  padding: `0 ${config.space.S100}`,
  lineHeight: 1,
  fontVariantNumeric: 'tabular-nums',
  flexShrink: 0,
});

// Mouse only. Native drag-and-drop on touch fights the board's own scrolling,
// so coarse pointers get no drag handle; the move up/down buttons next to it
// are plain taps and stay available everywhere.
export const UploadCardDragHandle = style({
  cursor: 'grab',
  ':active': {
    cursor: 'grabbing',
  },
  '@media': {
    '(hover: none), (pointer: coarse)': {
      display: 'none',
    },
  },
});
