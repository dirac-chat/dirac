type Row = { contains: (other: never) => boolean };
type Target = { closest: (selectors: string) => unknown };

/** What a double click on a message does not answer it from. */
const NOT_A_REPLY = 'button, a, [role="button"], img, video, audio';

/**
 * Whether a double click on a message row answers the message. React passes
 * on events from portals, so a double tap in a viewer opened from the
 * message reaches its row without being in it; and a second tap on a
 * picture or a video belongs to its viewer.
 */
export const doubleClickReplies = <T extends Target>(row: Row, target: T): boolean =>
  row.contains(target as never) && !target.closest(NOT_A_REPLY);
