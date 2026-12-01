// Addresses of files the send queue holds for messages that are not sent
// yet. The service worker answers them from the account's worker instead of
// the homeserver (see `sw.ts`).

const LOCAL_SERVER = 'send-queue.localhost';
const LOCAL_PATTERN = /^\/_matrix\/client\/v1\/media\/(?:download|thumbnail)\/([^/]+)\/([^/?#]+)/;

/** The media ID of a request for a file the send queue holds. */
export const localMediaId = (url: string): string | undefined => {
  const match = LOCAL_PATTERN.exec(new URL(url).pathname);
  if (!match || decodeURIComponent(match[1]) !== LOCAL_SERVER) return undefined;
  return decodeURIComponent(match[2]);
};
