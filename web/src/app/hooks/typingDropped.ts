import type { TypingShown } from '../../backend/protocol.gen';

/**
 * Those the user dropped from a room's typing line ("Drop Typing Status"), each
 * with whether the homeserver still named them at the last look. Someone
 * dropped stays away until the homeserver newly names them: after it stopped
 * naming them, or after they were gone from the line.
 */
export type Dropped = ReadonlyMap<string, boolean>;

/** Drops everyone the room shows now. */
export const dropAll = (shown: TypingShown): Dropped =>
  new Map([
    ...shown.stopped.map((userId): [string, boolean] => [userId, false]),
    ...shown.typing.map((userId): [string, boolean] => [userId, true]),
  ]);

/** Follows what the room shows: the same map when nothing changed for it. */
export const followDropped = (dropped: Dropped, shown: TypingShown): Dropped => {
  let changed = false;
  const next = new Map<string, boolean>();
  dropped.forEach((wasNamed, userId) => {
    const named = shown.typing.includes(userId);
    const kept = named ? wasNamed : shown.stopped.includes(userId);
    if (!kept) {
      changed = true;
      return;
    }
    if (named !== wasNamed) changed = true;
    next.set(userId, named);
  });
  return changed ? next : dropped;
};

/** Who the room's typing line shows: the typing first, then the stopped. */
export const typingLine = (shown: TypingShown, dropped: Dropped): string[] =>
  [...shown.typing, ...shown.stopped].filter((userId) => !dropped.has(userId));
