import { isServerName } from '../../utils/serverName';

/**
 * The server someone means by what they typed: its name, a link to it, or the
 * address of a person or a room on it. `undefined` when that names no server.
 */
export const tidyServerName = (typed: string): string | undefined => {
  let name = typed
    .replace(/\s+/g, '')
    .toLowerCase()
    .replace(/^https?:\/\//, '');
  if (/^[@#!]/.test(name)) {
    const colon = name.indexOf(':');
    name = colon === -1 ? '' : name.slice(colon + 1);
  }
  name = name.replace(/[/?#].*$/, '');
  return isServerName(name) ? name : undefined;
};
