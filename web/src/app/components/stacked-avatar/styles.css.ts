import { style } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { ContainerColor, color, config } from 'folds';

/** Each picture lies a little over the one before it, set apart by a line in the color below. */
const overlap = (by: string) =>
  style({ selectors: { '& + &': { marginLeft: `calc(0px - ${by})` } } });

const line = (role: ContainerColor) => ({
  backgroundColor: color[role].Container,
  color: color[role].OnContainer,
  border: `${config.borderWidth.B300} solid ${color[role].Container}`,
});

export const StackedAvatar = recipe({
  variants: {
    size: {
      '200': overlap(config.space.S200),
      '300': overlap(config.space.S300),
      '400': overlap(config.space.S400),
      '500': overlap(config.space.S500),
    },
    variant: {
      Background: line('Background'),
      Surface: line('Surface'),
      SurfaceVariant: line('SurfaceVariant'),
      Primary: line('Primary'),
      Secondary: line('Secondary'),
      Success: line('Success'),
      Warning: line('Warning'),
      Critical: line('Critical'),
    },
  },
  defaultVariants: { size: '400', variant: 'Surface' },
});

export type StackedAvatarVariants = RecipeVariants<typeof StackedAvatar>;
