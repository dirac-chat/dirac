/**
 * How long another user is shown typing after they started, whatever the
 * homeserver says after that: v1.9.3's `TYPING_TIMEOUT_MS`. A homeserver
 * that never times a notice out cannot leave one standing. As in v1.9.3, the
 * time counts from when the user appeared among those typing; they show again
 * once they stopped and started anew.
 */
export const TYPING_SHOWN_MS = 5000;

/** When each user who is typing started, by user ID. */
export type TypingSince = ReadonlyMap<string, number>;

/** When each user in `typing` started: kept for those who were typing before. */
export const followTyping = (
  since: TypingSince,
  typing: ReadonlyArray<string>,
  now: number
): TypingSince => new Map(typing.map((userId) => [userId, since.get(userId) ?? now]));

/** Those in `typing` who are still shown at `now`, in the same order. */
export const shownTyping = (
  since: TypingSince,
  typing: ReadonlyArray<string>,
  now: number
): string[] =>
  typing.filter((userId) => {
    const from = since.get(userId);
    return from !== undefined && now - from < TYPING_SHOWN_MS;
  });

/** When the next user still shown stops being shown, if anyone is. */
export const nextLapse = (since: TypingSince, now: number): number | undefined => {
  const lapses = [...since.values()]
    .map((from) => from + TYPING_SHOWN_MS)
    .filter((lapse) => lapse > now);
  return lapses.length > 0 ? Math.min(...lapses) : undefined;
};
