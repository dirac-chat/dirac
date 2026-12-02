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

/** The query parameter that names the account a queued file belongs to. */
export const LOCAL_ACCOUNT_PARAM = 'dirac_account';

/** A request for a file the send queue holds, with the account it names. */
export const withLocalMediaAccount = (url: string, slot: string): string => {
  if (localMediaId(url) === undefined) return url;
  const parsed = new URL(url);
  parsed.searchParams.set(LOCAL_ACCOUNT_PARAM, slot);
  return parsed.href;
};

/** The account a request for a queued file names. */
export const localMediaAccount = (url: string): string | undefined =>
  new URL(url).searchParams.get(LOCAL_ACCOUNT_PARAM) ?? undefined;
