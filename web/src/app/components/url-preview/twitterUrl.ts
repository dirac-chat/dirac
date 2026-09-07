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

    const pathname = u.pathname.replace(/\/+$/, '');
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

export function getTwitterStatusApiUrl(url: string, targetLang?: string): string | null {
  try {
    const u = parseTwitterUrl(url);
    if (!u) return null;
    const statusPath = getTwitterStatusPath(u.pathname);
    if (!statusPath) return null;

    // Appending a language code asks fxTwitter for a translation alongside the original.
    const path = targetLang ? `${statusPath}/${targetLang}` : statusPath;
    return `https://api.fxtwitter.com${path}`;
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
