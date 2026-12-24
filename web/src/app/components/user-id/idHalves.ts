/** The most of an ID's end that is kept however little room there is. */
const KEPT = 22;

/**
 * A user ID in two: what may be cut where there is too little room, and what
 * is not: the homeserver, or the end of one with a long name.
 */
export const idHalves = (userId: string): [string, string] => {
  const colon = userId.indexOf(':');
  const from = Math.max(colon < 1 ? 1 : colon, userId.length - KEPT);
  return [userId.slice(0, from), userId.slice(from)];
};
