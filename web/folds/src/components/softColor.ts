// Added for Dirac.
import { color, criticalFill } from "../theme/color.css";
import { ContainerColor, MainColor } from "./types";

/**
 * The text and edge colors of a soft or plain control. The accent fills only
 * a primary action (the Solid fill); a soft or plain control of the Primary
 * variant, such as a selected option or a menu entry, is drawn in the neutral
 * text color, so the accent stays rare.
 */
export const softColor = (
  variant: ContainerColor
): { ContainerLine: string; OnContainer: string } =>
  variant === "Primary" ? color.Secondary : color[variant];

/**
 * The fill of a solid control. A Critical one takes its own fill, deeper than
 * Critical.Main in dark so its white text stays readable.
 */
export const solidColor = (
  variant: MainColor
): { Main: string; MainHover: string; MainActive: string } =>
  variant === "Critical" ? criticalFill : color[variant];
