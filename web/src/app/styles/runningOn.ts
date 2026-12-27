/*
 * In the app of an iPhone or iPad what scrolls runs on under the home bar, and
 * its last row comes to rest above it. The layout's part around it keeps clear
 * of the edge and says with `--run-on` by how much what scrolls in it may
 * reach past that. Outside that app no rule here applies.
 */
export const RUNS_ON_APP = 'body[data-lists-run-on]';
export const RUN_ON = 'var(--run-on, 0px)';

/** For a part whose padding keeps `inset` clear at the window's lower edge. */
export const lettingRunOn = (inset?: string) => ({
  [`${RUNS_ON_APP} &`]: {
    vars: { '--run-on': inset ? `min(${inset}, var(--home-bar, 0px))` : 'var(--home-bar, 0px)' },
  },
});

/** For a box around what scrolls that hides what leaves it: it does not hide what runs on. */
export const showingWhatRunsOn = {
  [`${RUNS_ON_APP} &&`]: {
    overflow: 'visible',
    clipPath: `inset(0 0 calc(-1 * ${RUN_ON}) 0)`,
  },
} as const;
