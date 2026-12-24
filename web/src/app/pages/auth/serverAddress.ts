/** Only the scheme of an address, whose homeserver is still to be typed. */
const ONLY_SCHEME = /^https?:\/*$/i;

/**
 * A homeserver as typed or picked, as the pages take it: no surrounding
 * spaces, no slash at the end; nothing while only `https://` stands there.
 */
export const serverFromInput = (typed: string): string => {
  const address = typed.trim();
  return ONLY_SCHEME.test(address) ? '' : address.replace(/\/+$/, '');
};
