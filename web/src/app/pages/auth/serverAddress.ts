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

/**
 * Whether `name`, the server of a full Matrix ID, is the homeserver that was
 * picked as `picked` and found at `baseUrl`: case tells no names apart, nor
 * does `https://`.
 */
export const isPickedServer = (name: string, picked: string, baseUrl: string): boolean => {
  const named = name.toLowerCase();
  return (
    named === picked.toLowerCase().replace(/^https:\/\//, '') || named === new URL(baseUrl).host
  );
};
