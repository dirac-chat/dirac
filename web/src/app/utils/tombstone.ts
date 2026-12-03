/**
 * The text a replaced room shows: the one the room's summary gives, else the
 * tombstone's own `body`. Text that is only white space counts as none.
 */
export const tombstoneText = (body?: string, stateBody?: unknown): string | undefined =>
  [body, stateBody].find(
    (text): text is string => typeof text === 'string' && text.trim().length > 0
  );
