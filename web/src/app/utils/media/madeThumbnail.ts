/**
 * Whether the timeline asks the backend for a thumbnail of an encrypted
 * picture sent without one, which no homeserver can make but a host with the
 * media pre-fetch switched on makes of the picture. Otherwise the picture is
 * asked for as itself: a thumbnail request then would fetch the same file
 * under another name.
 */
export const asksForMadeThumbnail = ({
  encrypted,
  madeHere,
  showOriginal,
  failed,
}: {
  encrypted: boolean;
  /** The host makes them (`usePrefetchMakesThumbnails`). */
  madeHere: boolean;
  /** An animation small enough to play is shown as itself. */
  showOriginal: boolean;
  /** A thumbnail asked for before could not be shown. */
  failed: boolean;
}): boolean => encrypted && madeHere && !showOriginal && !failed;
