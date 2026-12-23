/**
 * A share of the window's height, without what an iPad's or iPhone's keyboard
 * covers of it (utils/pageStaysPut.ts). For what may be open while someone
 * types; elsewhere it is the same as `vh`.
 */
export const shownHeight = (percent: number): string =>
  `calc((100vh - var(--keyboard-cover, 0px)) * ${percent / 100})`;
