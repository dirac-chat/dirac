import { ComplexStyleRule } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { ContainerColor as Role, DefaultReset, color, config } from 'folds';

/** A surface in one of the theme's roles, and how it answers as a button. */
const surface = (role: Role): ComplexStyleRule => {
  const { Container, ContainerHover, ContainerActive, ContainerLine, OnContainer } = color[role];

  return {
    backgroundColor: Container,
    color: OnContainer,
    borderColor: ContainerLine,
    outlineColor: ContainerLine,

    selectors: {
      // Of two that apply at once the later one counts.
      '&:focus-visible': { backgroundColor: ContainerHover },
      'button&[aria-pressed=true]': { backgroundColor: ContainerActive },
      'button&:hover:where(:enabled)': { backgroundColor: ContainerHover },
      // Both kinds take the same color under the pointer; the line keeps them apart.
      'button&[aria-pressed=true]:hover:where(:enabled)': {
        boxShadow: `inset 0 0 0 ${config.borderWidth.B300} ${ContainerLine}`,
      },
      'button&:active:where(:enabled)': { backgroundColor: ContainerActive },
      'button&:disabled': { opacity: config.opacity.Disabled },
    },
  };
};

export const ContainerColor = recipe({
  base: [DefaultReset],
  variants: {
    variant: {
      Background: surface('Background'),
      Surface: surface('Surface'),
      SurfaceVariant: surface('SurfaceVariant'),
      Primary: surface('Primary'),
      Secondary: surface('Secondary'),
      Success: surface('Success'),
      Warning: surface('Warning'),
      Critical: surface('Critical'),
    },
  },
  defaultVariants: {
    variant: 'Surface',
  },
});
export type ContainerColorVariants = NonNullable<RecipeVariants<typeof ContainerColor>>;
