import { ComplexStyleRule, style } from '@vanilla-extract/css';
import { RecipeVariants, recipe } from '@vanilla-extract/recipes';
import { DefaultReset, color, config, toRem } from 'folds';
import { diracColor } from '../../../colors.css';

/** The space between two sections of a list. */
export const SECTION_GAP = 12;
/** The heading of a section. */
export const HEADING_HEIGHT = 32;
export const ROW_HEIGHT = 36;

export const Category = style([DefaultReset, { position: 'relative' }]);

export const CategoryHeader = style([
  DefaultReset,
  {
    display: 'flex',
    alignItems: 'center',
    gap: config.space.S100,
    height: toRem(HEADING_HEIGHT),
  },
]);

/** What of a row opens something: all of it but its options. */
export const Press = style([
  DefaultReset,
  {
    display: 'flex',
    flexGrow: 1,
    minWidth: 0,
    minHeight: 'inherit',
    color: 'inherit',
    textAlign: 'start',
    cursor: 'pointer',
    // The row answers to the pointer, not the words in it.
    ':hover': { textDecoration: 'none' },
    ':focus-visible': { outline: 'none' },
    selectors: {
      // A long press opens the row's menu, and marks no text.
      ':root[data-pointer=touch] &': { WebkitUserSelect: 'none', userSelect: 'none' },
    },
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
    // Held down it shows on the open row too, but not for its options.
    [`&:has(> ${Press}:active)`]: { backgroundColor: color.Background.ContainerActive },
    '&[data-highlight=true]': { color: diracColor.Unread },
  },
};

const ring = {
  outline: `${config.borderWidth.B500} solid ${color.Other.FocusRing}`,
  outlineOffset: `calc(0px - ${config.borderWidth.B500})`,
};

export const Item = recipe({
  base: [
    DefaultReset,
    {
      display: 'flex',
      width: '100%',
      minHeight: toRem(ROW_HEIGHT),
      cursor: 'pointer',
      outline: 'none',
      // The ring goes around the whole row, not around the link in it.
      selectors: { [`&:has(> ${Press}:focus-visible)`]: ring },
      '@supports': { 'not selector(:has(a))': { ':focus-within': ring } },
    },
  ],
  variants: {
    variant: { Background: background },
    // Between the corners of a card and those of a button.
    radii: { '400': { borderRadius: toRem(6) } },
  },
  defaultVariants: { variant: 'Background', radii: '400' },
});
export type ItemVariants = RecipeVariants<typeof Item>;

export const Content = style({
  display: 'flex',
  alignItems: 'center',
  flexGrow: 1,
  minWidth: 0,
  padding: `0 ${config.space.S300} 0 ${config.space.S200}`,
  fontWeight: config.fontWeight.W500,
  selectors: { '[data-highlight=true] &': { fontWeight: config.fontWeight.W600 } },
});

export const Options = style([
  DefaultReset,
  { display: 'flex', alignItems: 'center', flexShrink: 0, paddingRight: config.space.S200 },
]);
