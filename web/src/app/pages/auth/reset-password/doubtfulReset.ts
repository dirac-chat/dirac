import { withoutHttps } from '../serverAddress';

/**
 * The resets that ended so that nobody knows whether they changed the
 * password, each by its homeserver and email address. The form goes as
 * another page or homeserver is picked; these stay, until a reset of the
 * same goes through.
 */
const doubtful = new Set<string>();

const keyOf = (server: string, email: string): string =>
  JSON.stringify([withoutHttps(server), email.toLowerCase()]);

export const resetIsDoubtful = (server: string, email: string): boolean =>
  doubtful.has(keyOf(server, email));

export const doubtReset = (server: string, email: string): void => {
  doubtful.add(keyOf(server, email));
};

export const resetWentThrough = (server: string, email: string): void => {
  doubtful.delete(keyOf(server, email));
};
