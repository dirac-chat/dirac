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

/** The query parameter that names the account (its slot) a request is for. */
export const LOCAL_ACCOUNT_PARAM = 'dirac_account';
/** The query parameter that names the sign-in of that account. */
export const SIGN_IN_PARAM = 'dirac_signin';

/**
 * A media request of the app, with the account and the sign-in it is for:
 * the service worker lends it that sign-in's token and no other, and a file
 * the send queue holds is asked of that account's worker.
 */
export const withMediaOwner = (url: string, slot: string, signIn?: string): string => {
  const parsed = new URL(url);
  parsed.searchParams.set(LOCAL_ACCOUNT_PARAM, slot);
  if (signIn) parsed.searchParams.set(SIGN_IN_PARAM, signIn);
  return parsed.href;
};

/** The account and sign-in a media request names, if it names them. */
export const mediaOwner = (url: string): { slot?: string; signIn?: string } => {
  const { searchParams } = new URL(url);
  return {
    slot: searchParams.get(LOCAL_ACCOUNT_PARAM) ?? undefined,
    signIn: searchParams.get(SIGN_IN_PARAM) ?? undefined,
  };
};

/** The request as the homeserver gets it: without the app's own parameters. */
export const withoutMediaOwner = (url: string): string => {
  const parsed = new URL(url);
  parsed.searchParams.delete(LOCAL_ACCOUNT_PARAM);
  parsed.searchParams.delete(SIGN_IN_PARAM);
  return parsed.href;
};
