import { SERVER_BASE } from '../../../backend/serverHost';
import { otherSitesFetchedBy } from '../../host/ways';
import { trimTrailingSlash } from '../../utils/common';
// Keep API fetching, fallback previews, and rich-card rendering on the same host list.
const TWITTER_HOSTS = new Set([
  'x.com',
  'www.x.com',
  'mobile.x.com',
  'm.x.com',
  'twitter.com',
  'www.twitter.com',
  'mobile.twitter.com',
  'm.twitter.com',
]);

// X/Twitter embed services and aliases, including modes such as d., g., and c.
// https://github.com/FxEmbed/FxEmbed/blob/main/.env.example
// https://github.com/dylanpdx/BetterTwitFix/blob/main/readme.md
// https://github.com/Kyrela/FixTweetBot#awesome-fixers
// https://embedez.com/
const TWITTER_EMBED_DOMAINS = [
  'fxtwitter.com',
  'fixupx.com',
  'twittpr.com',
  'vxtwitter.com',
  'fixvx.com',
  'xfixup.com',
  'pxtwitter.com', // Legacy FxTwitter domain, retained for old messages.
  'xeezz.com',
  'twitterez.com',
  'jobna.me',
  'girlcockx.com',
  'stupidpenisx.com',
  'gockx.com',
  'yiffx.com',
  'skibidix.com',
  'mpregx.com',
  'furryfeetx.com',
  'hotyurisex.com',
  'boypussyx.com',
  'boycuntx.com',
  'cunnyx.com',
  'yaoisex.com',
  'autistic.kids',
  'forsenx.com',
  'ucobx.com',
  'hitlerx.com',
  'peepeepoopoodumdumtwitterx.org',
  'imthehottest18yearoldononlyfansx.com',
  'niggerfaggotx.com',
];

function parseTwitterUrl(url: string): URL | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const hostname = parsed.hostname.toLowerCase();
    const supported =
      TWITTER_HOSTS.has(hostname) ||
      TWITTER_EMBED_DOMAINS.some(
        (domain) => hostname === domain || hostname.endsWith(`.${domain}`)
      );
    return supported ? parsed : null;
  } catch {
    return null;
  }
}

export function isTwitterUrl(url: string): boolean {
  return parseTwitterUrl(url) !== null;
}

// Returns the canonical `/<user>/status/<id>` portion of a tweet path, dropping any
// trailing segments such as `/photo/1` or `/video/1`. fxTwitter's API 404s on those
// suffixes, so we normalize before building API/preview URLs (the displayed link keeps
// the original URL).
function getTwitterStatusPath(pathname: string): string | null {
  const match =
    pathname.match(/^\/(?:i\/web\/)?status\/\d+/i) || pathname.match(/^\/[^/]+\/status\/\d+/i);
  return match ? match[0] : null;
}

function isTwitterStatusPath(pathname: string): boolean {
  return getTwitterStatusPath(pathname) !== null;
}

export function getTwitterProfileHandle(url: string): string | null {
  try {
    const u = parseTwitterUrl(url);
    if (!u) return null;

    const pathname = trimTrailingSlash(u.pathname);
    if (!pathname || pathname === '/' || isTwitterStatusPath(pathname)) return null;

    const firstSegment = pathname.split('/').filter(Boolean)[0];
    if (!firstSegment) return null;

    const cleaned = firstSegment.replace(/^@/, '');
    if (!/^[A-Za-z0-9_]{1,15}$/.test(cleaned)) return null;

    const reservedRoutes = new Set([
      'compose',
      'explore',
      'hashtag',
      'home',
      'i',
      'intent',
      'login',
      'messages',
      'notifications',
      'search',
      'settings',
      'share',
      'signup',
    ]);

    if (reservedRoutes.has(cleaned.toLowerCase())) return null;
    return cleaned;
  } catch {
    return null;
  }
}

// The hosts fxTwitter's answers name for a tweet's pictures, avatars, posters
// and videos: the only ones a Dirac server fetches them from.
const TWEET_MEDIA_HOSTS = new Set(['pbs.twimg.com', 'video.twimg.com', 'mosaic.fxtwitter.com']);

/**
 * Whether `url` is a picture or a video on the hosts fxTwitter names for a
 * tweet's media (X's own), over https: not a host a sender of a link chose.
 */
export function onTweetMediaHost(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === 'https:' && !u.port && TWEET_MEDIA_HOSTS.has(u.hostname);
  } catch {
    return false;
  }
}

/**
 * fxTwitter's address for a tweet or a profile (`path`). A page of a Dirac
 * server connects to its own server only: it asks its server, which asks
 * fxTwitter.
 */
export function fxTwitterApiUrl(path: string): string {
  return otherSitesFetchedBy() === 'server'
    ? `${SERVER_BASE}/tweets/api${path}`
    : `https://api.fxtwitter.com${path}`;
}

/**
 * Where the page loads a tweet's picture or video from: the address itself,
 * or on a page of a Dirac server its server's copy of one on the hosts
 * fxTwitter names for them. Anything else the page loads from where it is,
 * as the desktop window and the web app do.
 */
export function tweetMediaUrl(url: string): string {
  if (!url || otherSitesFetchedBy() !== 'server') return url;
  try {
    const u = new URL(url);
    if (u.protocol === 'https:' && !u.port && TWEET_MEDIA_HOSTS.has(u.hostname)) {
      // Whole, as the page's other web addresses are: the video player takes
      // only those.
      const origin = globalThis.location?.origin ?? '';
      return `${origin}${SERVER_BASE}/tweets/media?url=${encodeURIComponent(u.href)}`;
    }
  } catch {
    // not an address
  }
  return url;
}

export function getTwitterStatusApiUrl(url: string, targetLang?: string): string | null {
  try {
    const u = parseTwitterUrl(url);
    if (!u) return null;
    const statusPath = getTwitterStatusPath(u.pathname);
    if (!statusPath) return null;

    // Appending a language code asks fxTwitter for a translation alongside the original.
    const path = targetLang ? `${statusPath}/${targetLang}` : statusPath;
    return fxTwitterApiUrl(path);
  } catch {
    return null;
  }
}

/**
 * Rewrite URLs to alternative frontends that provide better embed metadata.
 * Only affects the URL sent to the preview API, not the displayed link.
 */
export function getPreviewUrl(url: string): string {
  try {
    const u = parseTwitterUrl(url);
    if (!u) return url;
    // Use fxTwitter only for status URLs; profile pages can return unresolved placeholders.
    const statusPath = getTwitterStatusPath(u.pathname);
    if (statusPath) {
      return `https://fxtwitter.com${statusPath}`;
    }
  } catch {
    // invalid URL, return as-is
  }
  return url;
}

/**
 * What Dirac says of where a link to an X post goes, beside what the
 * homeserver does: who asks for the post there.
 */
export function fxTwitterAskerNote(): string {
  if (otherSitesFetchedBy() !== 'server') {
    return 'For links to X (Twitter), Dirac asks FxTwitter for the post, which then learns the link, your IP address and your language. Pictures and videos come from X or FxTwitter. If FxTwitter has no answer, your homeserver is asked.';
  }
  return 'For links to X (Twitter), your Dirac server asks FxTwitter for the post, and tells it your language for translations. Pictures and videos come through your Dirac server, from X or FxTwitter. If FxTwitter has no answer, your homeserver is asked.';
}

/** Copies of one lookup at fxTwitter, shared by every card that shows it. */
const pendingTwitter = new Map<
  string,
  { answer: Promise<unknown>; users: number; abort: AbortController }
>();

/**
 * fxTwitter's answer at `url`, one lookup per `key` (an account's post or
 * profile) however many cards show it at once: `release` once a card no
 * longer waits for it, and the lookup is called off when no card does.
 */
export function sharedTwitterLookup(
  key: string,
  url: string
): { answer: Promise<unknown>; release: () => void } {
  let entry = pendingTwitter.get(key);
  if (!entry) {
    const abort = new AbortController();
    const answer = fetch(url, { signal: abort.signal }).then((response) =>
      response.ok ? response.json() : null
    );
    const made = { answer, users: 0, abort };
    entry = made;
    pendingTwitter.set(key, made);
    answer
      .finally(() => {
        if (pendingTwitter.get(key) === made) pendingTwitter.delete(key);
      })
      .catch(() => undefined);
  }
  const shared = entry;
  shared.users += 1;
  let released = false;
  return {
    answer: shared.answer,
    release: () => {
      if (released) return;
      released = true;
      shared.users -= 1;
      if (shared.users === 0 && pendingTwitter.get(key) === shared) {
        pendingTwitter.delete(key);
        shared.abort.abort();
      }
    },
  };
}
