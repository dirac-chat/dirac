/** When to try again after a homeserver limited the attempts, in words. */
export const tryAgainIn = (retryAfterMs: number | undefined): string => {
  if (retryAfterMs === undefined) return 'Try again later.';
  const seconds = Math.ceil(retryAfterMs / 1000);
  if (seconds <= 1) return 'Try again in a moment.';
  if (seconds < 60) return `Try again in ${seconds} seconds.`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? 'Try again in a minute.' : `Try again in ${minutes} minutes.`;
};
