import { isServerName } from '../../utils/serverName';

/** A room named by its address or ID, and the servers a link names to reach it through. */
export type RoomAddress = { address: string; via: string[] };

const isAlias = (text: string): boolean => {
  const colon = text.indexOf(':');
  return /^#[^\s]+$/.test(text) && colon > 1 && isServerName(text.slice(colon + 1));
};

/** From room version 12 on, a room's ID names no server: it is a hash. */
const isRoomId = (text: string): boolean => {
  if (/^![\w-]{43}$/.test(text)) return true;
  const colon = text.indexOf(':');
  return /^![^\s]+$/.test(text) && colon > 1 && isServerName(text.slice(colon + 1));
};

const LINK = /^(?:https?:\/\/)?(?:www\.)?matrix\.to\/#\/([^?]*)(?:\?(.*))?$/i;

/**
 * The room a text is the address of: `#room:server`, `!id`, or a link of
 * matrix.to to a room or to a message in it. Anything else is no address,
 * a link to a person included.
 */
export const parseRoomAddress = (typed: string): RoomAddress | undefined => {
  const text = typed.trim();
  if (isAlias(text) || isRoomId(text)) return { address: text, via: [] };
  const link = LINK.exec(text);
  if (!link) return undefined;
  try {
    const address = decodeURIComponent(link[1].split('/')[0]);
    if (!isAlias(address) && !isRoomId(address)) return undefined;
    const via = new URLSearchParams(link[2] ?? '').getAll('via').filter(isServerName);
    return { address, via: [...new Set(via)] };
  } catch {
    return undefined;
  }
};
