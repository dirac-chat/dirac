// Modified for Dirac.
import { ComplexStyleRule, createVar } from "@vanilla-extract/css";
import { recipe, RecipeVariants } from "@vanilla-extract/recipes";
import { color } from "../../theme/color.css";
import { config } from "../../theme/config.css";
import { toRem } from "../../theme/util";
import { DefaultReset } from "../reset.css";
import { ContrastEdge, Disabled, FocusOutline } from "../selectorPreset.css";
import { MainColor } from "../types";
import { RadiiVariant } from "../variant.css";
import { softColor, solidColor } from "../softColor";

const Main = createVar();
const MainHover = createVar();
const MainActive = createVar();
const MainLine = createVar();
const OnMain = createVar();
const Container = createVar();
const ContainerHover = createVar();
const ContainerActive = createVar();
const ContainerLine = createVar();
const OnContainer = createVar();

const Hover = createVar();
const Active = createVar();
const UIBeforeAfterSpace = createVar();

const getVariant = (variant: MainColor): ComplexStyleRule => ({
  vars: {
    [Main]: solidColor(variant).Main,
    [MainHover]: solidColor(variant).MainHover,
    [MainActive]: solidColor(variant).MainActive,
    [MainLine]: color[variant].MainLine,
    [OnMain]: color[variant].OnMain,
    [Container]: color[variant].Container,
    [ContainerHover]: color[variant].ContainerHover,
    [ContainerActive]: color[variant].ContainerActive,
    [ContainerLine]: softColor(variant).ContainerLine,
    [OnContainer]: softColor(variant).OnContainer,
  },
});

export const Button = recipe({
  base: [
    DefaultReset,
    {
      minWidth: 0,
      maxWidth: "100%",
      display: "inline-flex",
      alignItems: "center",
      justifyContent: "center",
      cursor: "pointer",

      selectors: {
        "&[aria-pressed=true]": {
          backgroundColor: Active,
        },
        "&:focus-visible": {
          backgroundColor: Hover,
        },
        "&:active": {
          backgroundColor: Active,
        },
        "&[data-ui-before=true]": {
          paddingLeft: [UIBeforeAfterSpace],
        },
        "&[data-ui-after=true]": {
          paddingRight: [UIBeforeAfterSpace],
        },
      },
      // Hover background only on true-hover (mouse) devices; see MenuItem.css.ts.
      "@media": {
        "(hover: hover) and (pointer: fine), (any-hover: hover) and (any-pointer: fine)": {
          selectors: {
            "&:hover": {
              backgroundColor: Hover,
            },
          },
        },
      },
    },
    FocusOutline,
    Disabled,
  ],
  variants: {
    size: {
      "300": {
        vars: {
          [UIBeforeAfterSpace]: config.space.S200,
        },
        height: toRem(32),
        gap: config.space.S100,
        padding: `0 ${config.space.S300}`,
      },
      "400": {
        vars: {
          [UIBeforeAfterSpace]: config.space.S300,
        },
        height: toRem(40),
        gap: config.space.S200,
        padding: `0 ${config.space.S400}`,
      },
      "500": {
        vars: {
          [UIBeforeAfterSpace]: config.space.S400,
        },
        height: toRem(48),
        gap: config.space.S300,
        padding: `0 ${config.space.S500}`,
      },
    },
    variant: {
      Primary: getVariant("Primary"),
      Secondary: getVariant("Secondary"),
      Success: getVariant("Success"),
      Warning: getVariant("Warning"),
      Critical: getVariant("Critical"),
    },
    fill: {
      Solid: [
        ContrastEdge,
        {
          vars: {
            [Hover]: MainHover,
            [Active]: MainActive,
          },
          backgroundColor: Main,
          color: OnMain,
          borderColor: MainLine,
        },
      ],
      Soft: [
        ContrastEdge,
        {
          vars: {
            [Hover]: ContainerHover,
            [Active]: ContainerActive,
          },
          backgroundColor: Container,
          color: OnContainer,
          borderColor: ContainerLine,
        },
      ],
      None: {
        vars: {
          [Hover]: ContainerHover,
          [Active]: ContainerActive,
        },
        backgroundColor: "inherit",
        color: Main,
        borderColor: Main,
      },
    },
    outlined: {
      true: {
        borderWidth: config.borderWidth.B400,
      },
    },
    radii: RadiiVariant,
  },
  defaultVariants: {
    size: "400",
    variant: "Primary",
    fill: "Solid",
    radii: "400",
  },
});

export type ButtonVariants = RecipeVariants<typeof Button>;
