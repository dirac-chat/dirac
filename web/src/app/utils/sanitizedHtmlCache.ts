import { sanitizeCustomHtml } from './sanitize';

// sanitize-html is the most expensive step of rendering a formatted body and
// is a pure function of its input, so the output is shared across mounts of
// the same content: rows scrolled out of the virtual window and back in, a
// local echo remounting under its real event id, the same message quoted in
// several places. Bounded by both entry count and total character budget with
// least-recently-used eviction; Map iteration order is insertion order, so
// re-inserting on a hit keeps recent entries last.
export const SANITIZED_HTML_CACHE_LIMIT = 500;
// Bodies above this are not cached so a handful of huge messages cannot pin
// megabytes of HTML in memory.
export const SANITIZED_HTML_CACHE_MAX_LENGTH = 20_000;
// Total retained character budget (keys + sanitized values, ~2 MB in UTF-16).
export const SANITIZED_HTML_CACHE_MAX_CHARS = 1_000_000;

const sanitizedHtmlCache = new Map<string, string>();
let sanitizedHtmlCacheChars = 0;

export const getSanitizedCustomHtml = (customHtml: string): string => {
  const cached = sanitizedHtmlCache.get(customHtml);
  if (cached !== undefined) {
    sanitizedHtmlCache.delete(customHtml);
    sanitizedHtmlCache.set(customHtml, cached);
    return cached;
  }
  const sanitized = sanitizeCustomHtml(customHtml);
  if (
    customHtml.length <= SANITIZED_HTML_CACHE_MAX_LENGTH &&
    sanitized.length <= SANITIZED_HTML_CACHE_MAX_LENGTH
  ) {
    sanitizedHtmlCache.set(customHtml, sanitized);
    sanitizedHtmlCacheChars += customHtml.length + sanitized.length;
    while (
      sanitizedHtmlCache.size > SANITIZED_HTML_CACHE_LIMIT ||
      sanitizedHtmlCacheChars > SANITIZED_HTML_CACHE_MAX_CHARS
    ) {
      const oldest = sanitizedHtmlCache.entries().next();
      if (oldest.done) break;
      const [oldestKey, oldestValue] = oldest.value;
      sanitizedHtmlCache.delete(oldestKey);
      sanitizedHtmlCacheChars -= oldestKey.length + oldestValue.length;
    }
  }
  return sanitized;
};

/** Clears all cached sanitized HTML bodies (called on account logout/removal). */
export const clearSanitizedHtmlCache = (): void => {
  sanitizedHtmlCache.clear();
  sanitizedHtmlCacheChars = 0;
};

export const getSanitizedHtmlCacheStats = (): { entries: number; chars: number } => ({
  entries: sanitizedHtmlCache.size,
  chars: sanitizedHtmlCacheChars,
});
