// Modified for Dirac.
import { ComplexStyleRule, createVar, style } from "@vanilla-extract/css";
import { recipe, RecipeVariants } from "@vanilla-extract/recipes";
import { color } from "../../theme/color.css";
import { config } from "../../theme/config.css";
import { toRem } from "../../theme/util";
import { DefaultReset } from "../reset.css";
import { Disabled, FocusOutline } from "../selectorPreset.css";
import { MainColor } from "../types";

const Main = createVar();
const OnMain = createVar();

const getVariant = (variant: MainColor): ComplexStyleRule => ({
  vars: {
    [Main]: color[variant].Main,
    [OnMain]: color[variant].OnMain,
  },
});

const SwitchBase = style({
  flexShrink: "0",
  display: "inline-flex",
  alignItems: "center",
  width: toRem(44),
  height: toRem(24),
  // Off: a filled gray track mixed from the text color, so it reads on
  // every surface of both themes. On: the variant's color.
  backgroundColor: `color-mix(in srgb, ${color.Secondary.Main} 32%, transparent)`,
  borderRadius: config.radii.Pill,
  cursor: "pointer",
  transition: "background-color 150ms ease-out",

  selectors: {
    "&[aria-checked=true]": {
      backgroundColor: Main,
    },
  },
  "@media": {
    "(prefers-reduced-motion: reduce)": {
      transition: "none",
    },
  },
});

export const Switch = recipe({
  base: [DefaultReset, SwitchBase, FocusOutline, Disabled],
  variants: {
    variant: {
      Primary: getVariant("Primary"),
      Secondary: getVariant("Secondary"),
      Success: getVariant("Success"),
      Warning: getVariant("Warning"),
      Critical: getVariant("Critical"),
    },
  },
  defaultVariants: {
    variant: "Primary",
  },
});

export type SwitchVariants = RecipeVariants<typeof Switch>;

export const SwitchThumb = style([
  DefaultReset,
  {
    width: toRem(18),
    height: toRem(18),
    display: "inline-flex",
    justifyContent: "center",
    alignItems: "center",

    // A white knob in both states and both themes; its icon (if any) takes
    // the track's color.
    transform: `translateX(${toRem(3)})`,
    backgroundColor: "#FFFFFF",
    color: "transparent",
    borderRadius: config.radii.Pill,
    boxShadow: "0 1px 2px rgba(0, 0, 0, 0.24)",
    transition: "transform 150ms ease-out",

    selectors: {
      [`${SwitchBase}[aria-checked=true] &`]: {
        transform: `translateX(${toRem(23)})`,
        color: Main,
      },
    },
    "@media": {
      "(prefers-reduced-motion: reduce)": {
        transition: "none",
      },
    },
  },
]);
