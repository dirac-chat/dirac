import { ComplexStyleRule, style } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

/** The space between two sections of a list. */
export const SECTION_GAP = 16;
/** The heading of a section. */
export const HEADING_HEIGHT = 28;
export const ROW_HEIGHT = 36;

export const Category = style([DefaultReset, { position: 'relative' }]);

export const CategoryHeader = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: config.space.S100,
    height: toRem(HEADING_HEIGHT),
  },
]);

const background: ComplexStyleRule = {
  backgroundColor: color.Background.Container,
  color: color.Background.OnContainer,
  selectors: {
    '&:hover, &:focus-visible, &[data-hover=true]': {
      backgroundColor: color.Background.ContainerHover,
    },
    '&[aria-selected=true]': { backgroundColor: diracColor.Selected },
    '&[data-highlight=true]': { color: diracColor.Unread },
  },
};

export const Item = recipe({
  base: [
    DefaultReset,
    {
      display: 'flex',
      width: '100%',
      minHeight: toRem(ROW_HEIGHT),
      cursor: 'pointer',
      selectors: {
        // The ring goes around the whole row, not around the link in it.
        '&:focus-visible, &:has(> :focus-visible)': {
          outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}`,
          outlineOffset: toRem(-2),
        },
      },
    },
  ],
  variants: {
    variant: { Background: background },
    radii: { '400': { borderRadius: config.radii.R400 } },
  },
  defaultVariants: { variant: 'Background', radii: '400' },
});
export type ItemVariants = RecipeVariants<typeof Item>;

/** What of a row opens something: all of it but its options. */
export const Press = style([
  DefaultReset,
  {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 'inherit',
    color: 'inherit',
    textAlign: 'left',
    cursor: 'pointer',
    ':focus-visible': { outline: 'none' },
  },
]);

export const Content = style({
  display: 'flex',
  alignItems: 'center',
  flexGrow: 1,
  minWidth: 0,
  padding: `0 ${config.space.S200}`,
  fontWeight: config.fontWeight.W500,
  selectors: { '[data-highlight=true] &': { fontWeight: config.fontWeight.W600 } },
});

export const Options = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', flexShrink: 0, paddingRight: config.space.S200 },
]);
