import { createContainer } from '@vanilla-extract/css';

/** The width a page of the settings has: its layout goes by that, not by the kind of device. */
export const pageWidth = createContainer();
/** From here a section's name stands beside its rows. */
export const wide = `${pageWidth} (min-width: ${760 / 16}rem)`;
/** Up to here a wide control stands under its name. */
export const narrow = `${pageWidth} (max-width: ${519 / 16}rem)`;
