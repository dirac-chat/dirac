const HOVER = /:hover(?![\w-])/g;
const WHILE_POINTING = ":where(:root:not([data-pointer='touch']) *)";

/** `selector` with each `:hover` only while the user does not touch. */
export const withoutTouch = (selector) =>
  selector.replace(HOVER, (hover) => `${hover}${WHILE_POINTING}`);

/**
 * A PostCSS plugin: a tap leaves the element under it in `:hover` until the
 * next tap elsewhere, so every hover style of the app and of folds holds
 * only while the user points with something that hovers
 * (`src/app/utils/pointerInput.ts`). `:where` keeps each rule's weight.
 */
export const touchHover = () => ({
  postcssPlugin: 'dirac-touch-hover',
  Once(root) {
    root.walkRules((rule) => {
      // eslint-disable-next-line no-param-reassign
      if (rule.selector.includes(':hover')) rule.selector = withoutTouch(rule.selector);
    });
  },
});
touchHover.postcss = true;
