/**
 * Addresses the app no longer uses, and where they lead now.
 *
 * Direct and Inbox became sections of Home. Their addresses still arrive from
 * saved places (the last address of each account, a section's last address),
 * from history entries, from links and bookmarks, so each one is mapped onto
 * the Home address that shows the same thing. Everything else passes through
 * unchanged. Room and event segments are moved as they are, still encoded, and
 * the query (`thread`, `viaServers`, `only`, `userId`) and fragment stay.
 */

const splitPath = (path: string): [string, string] => {
  const at = path.search(/[?#]/);
  return at === -1 ? [path, ''] : [path.slice(0, at), path.slice(at)];
};

/** A fixed segment as the router compares it: decoded, any case. */
const named = (segment: string | undefined): string | undefined => {
  if (segment === undefined) return undefined;
  try {
    return decodeURIComponent(segment).toLowerCase();
  } catch {
    return segment.toLowerCase();
  }
};

/**
 * The current address for an app path (pathname with an optional query and
 * fragment). Old Direct and Inbox addresses become their Home address; every
 * other path is returned as it came.
 *
 * The fixed segments are compared as the router matches them, decoded and in
 * any case, and empty segments (repeated slashes) are skipped, so every old
 * address the router takes to its redirect is mapped. A room's and an event's
 * segments are copied as they were written.
 */
export const toCurrentAppPath = (path: string): string => {
  const [pathname, rest] = splitPath(path);
  const segments = pathname.split('/').filter((segment) => segment !== '');
  const [first, ...tail] = segments;
  switch (named(first)) {
    case 'direct': {
      if (tail.length === 0) return `/home/${rest}`;
      if (tail.length === 1 && named(tail[0]) === 'create') return `/home/new-chat/${rest}`;
      const trailing = pathname.endsWith('/') ? '/' : '';
      return `/home/${tail.join('/')}${trailing}${rest}`;
    }
    case 'inbox':
      return named(tail[0]) === 'invites' && tail.length === 1
        ? `/home/invites/${rest}`
        : `/home/notifications/${rest}`;
    case 'home':
      // An old placeholder route under Home; nothing ever showed there.
      if (tail.length === 1 && named(tail[0]) === 'join') return `/home/${rest}`;
      // Creating was a page there: a saved place is not asking for it again.
      if (tail.length === 1 && named(tail[0]) === 'create') return '/home/';
      return path;
    case 'create':
      return tail.length === 0 ? '/home/' : path;
    default:
      return path;
  }
};

/**
 * The router's patterns for the old addresses, whose loader redirects them.
 * Each names its segments: a splat alone ranks below a space's room route,
 * which would take `/direct/<room>/<event>/` for a space called "direct".
 */
export const LEGACY_ROUTE_PATHS = [
  '/direct/',
  '/direct/:roomIdOrAlias/:eventId?/',
  '/direct/*',
  '/inbox/',
  '/inbox/:section/',
  '/inbox/*',
];

/** Whether an app path is an old address that `toCurrentAppPath` changes. */
export const isLegacyAppPath = (path: string): boolean => toCurrentAppPath(path) !== path;
