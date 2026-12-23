// What a color or a shadow of the theme comes to in the running page, so that
// a suite can name the role it expects instead of a value of one theme.

import { color, config } from 'folds';
import { diracColor } from '../../src/colors.css';

const roles: Record<string, Record<string, string>> = { ...color, dirac: diracColor };

/** `Surface.Container`, `dirac.HeaderLine`, as the browser computes them. */
export const themeValue = (
  name: string,
  property: 'backgroundColor' | 'boxShadow' = 'backgroundColor'
): string => {
  const [group, role] = name.split('.');
  const value = roles[group]?.[role];
  if (!value) throw new Error(`The theme has no ${name}`);
  const probe = document.createElement('div');
  probe.style[property] = value;
  document.body.append(probe);
  const computed = getComputedStyle(probe)[property];
  probe.remove();
  return computed;
};

/** The opacity the theme gives what is disabled. */
export const disabledOpacity = (): string => {
  const probe = document.createElement('div');
  probe.style.opacity = config.opacity.Disabled;
  document.body.append(probe);
  const { opacity } = getComputedStyle(probe);
  probe.remove();
  return opacity;
};
