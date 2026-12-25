/** How long to wait, in words, to follow "in". */
export const waitInWords = (ms: number): string => {
  const seconds = Math.ceil(ms / 1000);
  if (seconds <= 1) return 'a moment';
  if (seconds < 60) return `${seconds} seconds`;
  const minutes = Math.ceil(seconds / 60);
  return minutes === 1 ? 'a minute' : `${minutes} minutes`;
};

/** When to try again after a homeserver limited the attempts, in words. */
export const tryAgainIn = (retryAfterMs: number | undefined): string =>
  retryAfterMs === undefined ? 'Try again later.' : `Try again in ${waitInWords(retryAfterMs)}.`;
