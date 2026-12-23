import { find } from 'linkifyjs';
import { withoutEnd } from './common';
import { normalForm } from './unicode';

/** Signs that set the direction of the text after them until another one ends it. */
const DIRECTION = /[\u202A-\u202E\u2066-\u2069]/;
/** Those that turn each letter, whatever its script. */
const OVERRIDES = /[\u202D\u202E]/g;

/** Whether the direction of what follows may change in this text. */
export const setsDirection = (text: string): boolean => DIRECTION.test(text);

/** The words of a link in the order they were written in. */
export const inWrittenOrder = (words: string): string => words.replace(OVERRIDES, '');

/** Words as they look: without signs that do not show, and each letter in its plain form. */
const asSeen = (words: string): string =>
  normalForm(words, 'NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/g, ' ')
    .trim();

/** Endings of file names that are also those of sites. */
const FILE = /^[\w+-][\w.+-]*\.(?:cc|md|mov|pl|ps|py|rs|sh|zip)$/i;

type Shown = { address: string; email: boolean; cut: boolean };

/** The addresses that words read as; `cut` when they end with an ellipsis. */
const addressesIn = (words: string): Shown[] => {
  const addresses = find(words)
    .filter(({ isLink, value }) => isLink && !FILE.test(value))
    .map(({ value, type, end }) => ({
      address: value,
      email: type === 'email',
      cut: words.startsWith('...', end),
    }));
  // Also those that are only addresses because they say so.
  Array.from(words.matchAll(/https?:\/\/[^\s<>"']+/gi)).forEach(([found]) => {
    if (addresses.some(({ address }) => found.startsWith(address))) return;
    const address = withoutEnd(found, '.,:;!?)]}');
    addresses.push({ address, email: false, cut: /\.{3}$/.test(found) });
  });
  return addresses;
};

const urlOf = (address: string): URL | undefined => {
  try {
    return new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(address) ? address : `https://${address}`);
  } catch {
    return undefined;
  }
};
const siteOf = ({ host }: URL): string => host.replace(/^www\./, '');
const decoded = (text: string): string => {
  try {
    return decodeURIComponent(text);
  } catch {
    return text;
  }
};
/** Where on its site an address leads. */
const placeOf = ({ pathname, search, hash }: URL): string =>
  decoded(pathname + search + hash).replace(/\/$/, '');

const leadsTo = ({ address, email, cut }: Shown, target: URL): boolean => {
  if (email) {
    const [, server] = address.toLowerCase().split('@');
    return target.protocol === 'mailto:'
      ? decoded(target.pathname).toLowerCase() === address.toLowerCase()
      : siteOf(target) === server;
  }
  const said = urlOf(address);
  if (!said || siteOf(said) !== siteOf(target)) return false;
  const place = placeOf(target);
  // Long addresses are often shown with an ellipsis within them or at their end.
  const [start, ...rest] = placeOf(said).split('...');
  if (!place.startsWith(start)) return false;
  if (cut || rest.length > 0) return place.endsWith(rest[rest.length - 1] ?? '');
  return place.length === start.length || '/?#&'.includes(place[start.length]);
};

/** Whether words read as an address, of a site, a page or a mailbox. */
export const readsAsAddress = (words: string): boolean => addressesIn(asSeen(words)).length > 0;

/** Where a link leads when its words read as another address; else undefined. */
export const otherAddress = (words: string, href: string): string | undefined => {
  const seen = asSeen(words);
  const addresses = addressesIn(seen);
  if (addresses.length === 0 || !URL.canParse(href)) return undefined;
  const target = new URL(href);
  // The ID of someone or of a room is no address, though a site is in it.
  if (/^[@#!][^\s:]+:\S+$/.test(seen) && decoded(href).includes(seen)) return undefined;
  return addresses.every((shown) => leadsTo(shown, target)) ? undefined : target.href;
};

/**
 * Whether the words of a link to a room say more than which room it is, such
 * as "what we said about it". They do not when they are empty, a name or an
 * address, of whatever.
 */
export const saysMoreThanRoom = (words: string, roomName: string | undefined): boolean => {
  const seen = asSeen(words);
  if (!seen || /^[@#!+$]/.test(seen)) return false;
  if (roomName !== undefined && seen === asSeen(roomName)) return false;
  return !readsAsAddress(seen);
};
