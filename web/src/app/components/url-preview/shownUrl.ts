import { tryDecodeURIComponent } from '../../utils/dom';

/** What does not show, but breaks the line or turns the text after it. */
const UNSEEN = /[\p{Cc}\u2028\u2029\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/gu;

/** A site as it is written: letters and numbers of any script, dots, and a port. */
const SITE = /^[\p{L}\p{N}\p{M}._-]+(?::\d+)?$/u;

/** So much of a site has its place in a card, which cuts a line at its end. */
const LONGEST_SITE = 32;

/**
 * A web address as a card shows it: with its site as it is, whatever is
 * written before that, and the rest in readable letters. What would turn or
 * break the text stays in code.
 */
export const shownUrl = (url: string): string => {
  const parts = /^\s*(https?:\/\/)([^/?#\\]*)([^]*)$/iu.exec(url);
  const readable = tryDecodeURIComponent(parts?.[3] ?? url).replace(UNSEEN, encodeURIComponent);
  if (!parts) return readable;
  const [, scheme, authority] = parts;
  const written = authority.slice(authority.lastIndexOf('@') + 1);
  let site = written;
  if (!SITE.test(written)) {
    try {
      site = new URL(url).host;
    } catch {
      site = written.replace(UNSEEN, encodeURIComponent);
    }
  }
  // The end of a site says whose it is.
  if (site.length > LONGEST_SITE) site = `…${site.slice(-LONGEST_SITE)}`;
  return `${scheme}${site}${readable}`;
};

/** The video that an address of YouTube shows. */
export const youTubeVideoId = (url: string): string | undefined => {
  try {
    const { hostname, pathname, search } = new URL(url);
    const place = `${pathname}${search}`;
    if (/^(?:.+\.)?youtu\.be$/.test(hostname)) return place.match(/^\/([\w-]+)/)?.[1];
    if (/^(?:.+\.)?youtube\.com$/.test(hostname))
      return place.match(/^\/(?:watch\?v=|shorts\/)([\w-]+)/)?.[1];
  } catch {
    // Not an address.
  }
  return undefined;
};
