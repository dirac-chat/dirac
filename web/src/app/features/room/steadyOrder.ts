/**
 * The places of what comes and goes in a list that people press in: each has
 * its place from when it first came, also after it was away, and what is new
 * stands behind. The same array as before where nothing is new.
 */
export const placesOf = (places: readonly string[], now: readonly string[]): readonly string[] => {
  const known = new Set(places);
  const more = now.filter((key) => !known.has(key));
  return more.length > 0 ? [...places, ...more] : places;
};

/** Who has read an entry, as they are shown. */
export type ShownReaders = { eventId?: string; userIds: readonly string[] };

const sameList = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((one, at) => one === b[at]);

/**
 * The readers of the newest entry (`userIds` from who read first), the last of
 * them first. As long as the entry stays the newest nobody changes place: who
 * is new stands in front of the others. The same object as `last` where nobody
 * came or left. An entry is told by its event: its own ID changes with each start of the timeline.
 */
export const readersInPlace = (
  last: ShownReaders,
  eventId: string,
  userIds: readonly string[]
): ShownReaders => {
  const newestFirst = [...userIds].reverse();
  let next = newestFirst;
  if (last.eventId === eventId) {
    const before = new Set(last.userIds);
    const now = new Set(userIds);
    next = [
      ...newestFirst.filter((userId) => !before.has(userId)),
      ...last.userIds.filter((userId) => now.has(userId)),
    ];
    if (sameList(next, last.userIds)) return last;
  }
  return { eventId, userIds: next };
};
