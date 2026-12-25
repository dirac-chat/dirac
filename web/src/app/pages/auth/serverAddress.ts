import {
  ClientConfig,
  clientAllowedServer,
  clientDefaultServer,
} from '../../hooks/useClientConfig';
import { getMxIdLocalPart, getMxIdServer, isUserId } from '../../utils/matrix';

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

/** A homeserver's name to compare by: neither capitals nor `https://` tell two apart. */
export const withoutHttps = (name: string): string => name.toLowerCase().replace(/^https:\/\//, '');

/**
 * The homeserver a page shows for the one an address names, if it names any.
 * `refused`: it names one that is not taken, so another is shown, and what
 * the address fills in was not meant for that one.
 */
export const serverOfAddress = (
  config: ClientConfig,
  asked: string | undefined
): { server: string; refused: boolean } => {
  const named = serverFromInput(asked ?? '');
  if (named && clientAllowedServer(config, named)) return { server: named, refused: false };
  const server = clientDefaultServer(config);
  return { server, refused: named !== '' && withoutHttps(named) !== withoutHttps(server) };
};

/**
 * Whether `name`, the server of a full Matrix ID, is the homeserver that was
 * picked as `picked` and found at `baseUrl`: case tells no names apart, nor
 * does `https://`.
 */
export const isPickedServer = (name: string, picked: string, baseUrl: string): boolean => {
  const named = name.toLowerCase();
  return named === withoutHttps(picked) || named === new URL(baseUrl).host;
};

/**
 * Who signs in, as the homeserver is told: a full Matrix ID has its server
 * in lower case, since Tuwunel takes any other for that of another server.
 * Its first part stays as typed, as does a plain name or an email address.
 */
export const userToSend = (typed: string): string =>
  isUserId(typed) ? `@${getMxIdLocalPart(typed)}:${getMxIdServer(typed)?.toLowerCase()}` : typed;
