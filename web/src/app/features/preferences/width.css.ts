import { createContainer } from '@vanilla-extract/css';

/** The width a page of the settings has: its layout goes by that, not by the kind of device. */
export const pageWidth = createContainer();
/** From here a section's name stands beside its rows. */
export const wide = `${pageWidth} (min-width: ${760 / 16}rem)`;
/** Up to here the rows beside their sections' names are short. */
export const tight = `${pageWidth} (max-width: ${860 / 16}rem)`;
/** Up to here a wide control stands under its name. */
export const narrow = `${pageWidth} (max-width: ${519 / 16}rem)`;
/** Only letters larger than usual make a phone's page this narrow. */
export const squeezed = `${pageWidth} (max-width: 17rem)`;
