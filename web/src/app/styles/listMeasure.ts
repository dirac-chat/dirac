/**
 * The measure of the pages that list rooms in groups, in pixels, on wide and
 * narrow pages alike. A line keeps its distance from every button, field,
 * picture and word above and below it.
 */

/** The least distance between a line and what stands above or below it. */
export const LINE_DISTANCE = 12;

/** How high a button with words is. */
export const BUTTON = 32;

/** How high the heading of a group is above its line, with buttons in it or not. */
export const GROUP_HEADING = LINE_DISTANCE + BUTTON + LINE_DISTANCE;

/** A line itself. */
export const LINE = 1;
