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

type Alias = {
  /** The old address's first segment, lowercase, with its slashes. */
  prefix: string;
  /** The new address of the old section's own page, without a rest. */
  index: string;
  /** Old sub-pages (the rest after the prefix, lowercase) and their new addresses. */
  children: Record<string, string>;
  /** Where an unknown rest leads; `undefined` keeps the rest under Home. */
  fallback?: string;
};

const ALIASES: Alias[] = [
  {
    prefix: '/direct/',
    index: '/home/',
    children: { 'create/': '/home/new-chat/' },
  },
  {
    prefix: '/inbox/',
    index: '/home/notifications/',
    children: {
      'notifications/': '/home/notifications/',
      'invites/': '/home/invites/',
    },
    fallback: '/home/notifications/',
  },
  {
    // An old placeholder route; nothing ever showed there.
    prefix: '/home/join/',
    index: '/home/',
    children: {},
    fallback: '/home/',
  },
];

const splitPath = (path: string): [string, string] => {
  const at = path.search(/[?#]/);
  return at === -1 ? [path, ''] : [path.slice(0, at), path.slice(at)];
};

const withTrailingSlash = (pathname: string): string =>
  pathname.endsWith('/') ? pathname : `${pathname}/`;

/**
 * The current address for an app path (pathname with an optional query and
 * fragment). Old Direct and Inbox addresses become their Home address; every
 * other path is returned as it came.
 */
export const toCurrentAppPath = (path: string): string => {
  const [pathname, rest] = splitPath(path);
  const slashed = withTrailingSlash(pathname);
  const lower = slashed.toLowerCase();
  const alias = ALIASES.find(({ prefix }) => lower.startsWith(prefix));
  if (!alias) return path;

  const tail = slashed.slice(alias.prefix.length);
  if (tail === '') return alias.index + rest;
  const child = Object.keys(alias.children).find((name) => tail.toLowerCase() === name);
  if (child) return alias.children[child] + rest;
  if (alias.fallback) return alias.fallback + rest;
  // A room, with its event if any, keeps its segments as they were written.
  return `/home/${pathname.slice(alias.prefix.length)}${rest}`;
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
