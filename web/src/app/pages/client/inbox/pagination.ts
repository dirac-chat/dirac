/** A cursor must advance within this filter's list. */
export const nextNotificationCursor = (
  token: string | undefined,
  used: readonly string[]
): string | undefined => (token && !used.includes(token) ? token : undefined);
