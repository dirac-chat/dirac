import type { AccountSummary } from '../../../backend/protocol.gen';

/** Homeservers this tab's user chose to go on with although they, or the way to find them, are without encryption. */
const CHOSEN = 'dirac.withoutEncryption';

const readChosen = (): string[] => {
  try {
    const parsed: unknown = JSON.parse(window.sessionStorage.getItem(CHOSEN) ?? '[]');
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
};

/** The user goes on with the homeserver at `baseUrl` although they were asked (`asksAboutEncryption`). */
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

/** Whether `server`, as it was typed or picked, asks for a way there without encryption: `http://…`. */
const namedWithoutEncryption = (server: string): boolean => {
  try {
    return isWithoutEncryption(server);
  } catch {
    // A name alone.
    return false;
  }
};

/**
 * What the user is asked about before signing in at the homeserver at
 * `baseUrl`, which `server` led to: that nothing encrypts the way there
 * (`connection`), or that nothing did as it was looked up (`lookup`), so
 * that others may have named it. Nothing once they chose to go on with that
 * homeserver, or if an account on this device is signed in there, or was
 * until its session ended.
 */
export const asksAboutEncryption = (
  server: string,
  baseUrl: string,
  accounts: readonly Pick<AccountSummary, 'homeserver'>[]
): 'connection' | 'lookup' | undefined => {
  const connection = isWithoutEncryption(baseUrl);
  if (!connection && !namedWithoutEncryption(server)) return undefined;
  const { origin } = new URL(baseUrl);
  const sameServer = (url: string | undefined | null) => !!url && new URL(url).origin === origin;
  if (readChosen().includes(origin) || accounts.some((one) => sameServer(one.homeserver))) {
    return undefined;
  }
  return connection ? 'connection' : 'lookup';
};
