/** Where a row of the timeline is on screen, from its element's box. */
export type RowBox = { id: string; top: number; bottom: number };

/**
 * The newest row, of rows in timeline order, that reaches into the view
 * between `top` and `bottom`: what the user really sees last.
 */
export const latestRowInView = (
  rows: ReadonlyArray<RowBox>,
  top: number,
  bottom: number
): string | undefined => {
  for (let index = rows.length - 1; index >= 0; index -= 1) {
    const row = rows[index];
    if (row.bottom > top && row.top < bottom) return row.id;
  }
  return undefined;
};

/**
 * Whether the newest row of the room is on screen: the window reaches the
 * newest loaded row (`windowAtEnd`), and the last row it mounts reaches into
 * the view. Only then is the room read without the user asking.
 */
export const newestRowInView = (
  rows: ReadonlyArray<RowBox>,
  top: number,
  bottom: number,
  windowAtEnd: boolean
): boolean => {
  const newest = rows[rows.length - 1];
  return windowAtEnd && !!newest && latestRowInView(rows, top, bottom) === newest.id;
};
