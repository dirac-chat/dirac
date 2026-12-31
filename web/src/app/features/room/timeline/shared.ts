import { Focus } from '../../../../backend/protocol.gen';

/** Which events a timeline shows. */
export type TimelineParams = { roomId: string; focus: Focus; showHidden: boolean };

/**
 * How many rows are mounted at the newest message, as when a room opens, and
 * after Jump to Latest: v1.9.3's window there.
 */
export const LATEST_ROWS = 80;
/**
 * How many rows the window grows by at an edge as the view nears it, and how
 * many events a load asks for. Rows more than two screens past the other
 * edge leave the window (`useVirtualPaginator`), so that it stays near a
 * hundred rows at any depth, as in v1.9.3.
 */
export const PAGE_ROWS = 80;
/** How far down in its row what a message says begins; an event has no such place. */
export const wordsIn = (row: Element) => {
  const said = row.querySelector('[data-message-body]')?.getBoundingClientRect().top;
  return said === undefined ? undefined : said - row.getBoundingClientRect().top;
};
/** How far from the bottom, in pixels, still counts as being at the bottom. */
export const BOTTOM_SLACK = 48;
/** How long after the user's own scroll input a scroll counts as theirs. */
export const SCROLL_INPUT_MS = 800;
/** A room whose view was moved up by less than this is followed until it goes on. */
export const TURN_BEGINS = 2;
