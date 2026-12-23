import { style } from '@vanilla-extract/css';
import { config } from 'folds';

/*
 * A banner across the top of the window. It is a child of the root element
 * and the first thing in it, and it takes the strip under the status bar over
 * for as long as it shows: its color reaches to the edges of the screen, over
 * the root element's own insets (`--root-inset-*`, index.css), and its text
 * stays clear of them.
 */
export const TopBanner = style({
  flexShrink: 0,
  margin:
    'calc(-1 * var(--root-inset-top)) calc(-1 * var(--root-inset-right)) 0 calc(-1 * var(--root-inset-left))',
});

export const TopBannerText = style({
  paddingTop: `calc(var(--safe-area-top) + ${config.space.S100})`,
  paddingRight: `calc(var(--safe-area-right) + ${config.space.S300})`,
  paddingBottom: config.space.S100,
  paddingLeft: `calc(var(--safe-area-left) + ${config.space.S300})`,
});

/** What holds a banner that shows, for what stands below it. */
export const TopBannerShown = style({});

/*
 * Everything the banner stands above. While there is one, what is laid out
 * here begins below the status bar already: the inset at the top is zero for
 * all of it, and the app moves down by the height of the banner's text and no
 * more. What is fixed to the window in here keeps clear of the status bar by
 * `--window-inset-top`, which stays.
 */
export const BelowTopBanner = style({
  display: 'contents',
  selectors: {
    [`${TopBannerShown} ~ &`]: {
      vars: { '--safe-area-top': '0px' },
    },
  },
});
