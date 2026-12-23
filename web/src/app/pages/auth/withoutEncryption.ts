import type { AccountSummary } from '../../../backend/protocol.gen';

/** Homeservers without encryption this tab's user chose to go on with. */
const CHOSEN = 'dirac.withoutEncryption';

const readChosen = (): string[] => {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(CHOSEN) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** The user goes on with the homeserver at `baseUrl` although nothing encrypts the way there. */
export const goOnWithoutEncryption = (baseUrl: string): void => {
  try {
    const chosen = new Set(readChosen()).add(new URL(baseUrl).origin);
    window.sessionStorage.setItem(CHOSEN, JSON.stringify(Array.from(chosen)));
  } catch {
    // Without storage it is asked again on the next page.
  }
};

/** Whether requests to `url` can be read on the way: http, but not to this device itself. */
export const isWithoutEncryption = (url: string): boolean => {
  const { protocol, hostname } = new URL(url);
  if (protocol !== 'http:') return false;
  return !(hostname === 'localhost' || hostname === '[::1]' || /^127(\.\d+){3}$/.test(hostname));
};

/**
 * Whether the user is asked before signing in at the homeserver at
 * `baseUrl`: one without encryption, unless they chose to go on with it, or
 * an account on this device is signed in there, or was until its session
 * ended.
 */
export const asksAboutEncryption = (
  baseUrl: string,
  accounts: readonly Pick<AccountSummary, 'homeserver'>[]
): boolean => {
  if (!isWithoutEncryption(baseUrl)) return false;
  const { origin } = new URL(baseUrl);
  const sameServer = (url: string | undefined | null) => !!url && new URL(url).origin === origin;
  return !readChosen().includes(origin) && !accounts.some((one) => sameServer(one.homeserver));
};
