import { style } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { ContainerColor, color, config, toRem } from 'folds';

/**
 * Each picture lies a few pixels over the one before it, set apart by a line
 * around it, which takes no room of its own.
 */
const overlap = (pixels: number, line: keyof typeof config.borderWidth) =>
  style({
    outlineWidth: config.borderWidth[line],
    selectors: { '&:not(:first-child)': { marginLeft: toRem(-pixels) } },
  });

/** The line has the color of what the pictures lie on. */
const on = (role: ContainerColor) => style({ outlineColor: color[role].Container });

export const StackedAvatar = recipe({
  base: style({
    outlineStyle: 'solid',
    backgroundColor: color.Surface.Container,
    selectors: { 'button&': { cursor: 'pointer' } },
  }),
  variants: {
    size: {
      '200': overlap(6, 'B300'),
      '300': overlap(9, 'B400'),
      '400': overlap(10.5, 'B500'),
      '500': overlap(13, 'B600'),
    },
    variant: {
      Background: on('Background'),
      Surface: on('Surface'),
      SurfaceVariant: on('SurfaceVariant'),
      Primary: on('Primary'),
      Secondary: on('Secondary'),
      Success: on('Success'),
      Warning: on('Warning'),
      Critical: on('Critical'),
    },
  },
  defaultVariants: { size: '400', variant: 'Surface' },
});

export type StackedAvatarVariants = RecipeVariants<typeof StackedAvatar>;
