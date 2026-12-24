import type { ClientConfig } from '../hooks/useClientConfig';
import { trimTrailingSlash } from '../utils/common';

const read = async (): Promise<ClientConfig> => {
  const url = `${trimTrailingSlash(import.meta.env?.BASE_URL ?? '')}/config.json`;
  const config = await fetch(url, { method: 'GET' });
  return config.json();
};

let ahead: Promise<ClientConfig> | undefined;

/** Asks for the app's configuration before anything waits for it (`startAhead.ts`). */
export const readClientConfigAhead = (): void => {
  ahead = read();
  // Whoever waits for it hears of a failure.
  ahead.catch(() => undefined);
};

/** The app's configuration: the one asked for ahead first, then read again each time. */
export const readClientConfig = (): Promise<ClientConfig> => {
  const first = ahead;
  ahead = undefined;
  return first ?? read();
};
