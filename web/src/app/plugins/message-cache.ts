const CACHE_KEY = 'cinny_message_cache';
const MAX_CACHE_SIZE = 5000;

type CachedMessage = {
  body: string;
  msgtype?: string;
  sender: string;
  ts: number;
};

let cache: Record<string, CachedMessage> | null = null;

function getCache(): Record<string, CachedMessage> {
  if (cache === null) {
    try {
      cache = JSON.parse(localStorage.getItem(CACHE_KEY) || '{}');
    } catch {
      cache = {};
    }
  }
  return cache!;
}

function saveCache() {
  const c = getCache();
  const keys = Object.keys(c);
  if (keys.length > MAX_CACHE_SIZE) {
    keys
      .sort((a, b) => c[a].ts - c[b].ts)
      .slice(0, keys.length - MAX_CACHE_SIZE)
      .forEach((k) => delete c[k]);
  }
  localStorage.setItem(CACHE_KEY, JSON.stringify(c));
}

export function cacheMessage(
  eventId: string,
  body: string,
  sender: string,
  ts: number,
  msgtype?: string
) {
  const c = getCache();
  if (!c[eventId]) {
    c[eventId] = { body, sender, ts, msgtype };
    saveCache();
  }
}

export function getCachedMessage(eventId: string): CachedMessage | undefined {
  return getCache()[eventId];
}
