// Modified for Dirac.
import { style } from "@vanilla-extract/css";
import { config } from "../theme/config.css";
import { vars } from "../theme/vars.css";

export const FocusOutline = style({
  selectors: {
    "&:focus-visible": {
      outline: vars.outline.FocusRing,
      outlineOffset: 0,
    },
  },
  "@media": {
    "(forced-colors: active)": {
      selectors: { "&:focus-visible": { outline: "3px solid Highlight" } },
    },
  },
});

/**
 * The edge of what is told by its background alone. A
 * contrast theme of the system takes every background away. An outline within
 * it, which takes no place, so that nothing else changes in any theme.
 */
export const ContrastEdge = style({
  "@media": {
    "(forced-colors: active)": { outline: "1px solid ButtonText", outlineOffset: -1 },
  },
});

export const Disabled = style({
  selectors: {
    "&[disabled], &[aria-disabled=true]": {
      opacity: `${config.opacity.Disabled} !important`,
      cursor: "not-allowed",
    },
  },
});
