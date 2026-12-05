/**
 * The rules of a Cloudflare `_headers` file, in order: each a path pattern
 * and its lines, a header to set (`[name, value]`) or one to remove
 * (`[name]`, written `! Name`), in the order they are written.
 */
export function parseHeaders(text) {
  const rules = [];
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (trimmed === '' || trimmed.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      rules.push({ pattern: trimmed, lines: [] });
    } else if (rules.length > 0) {
      const { lines } = rules[rules.length - 1];
      if (trimmed.startsWith('!')) lines.push([trimmed.slice(1).trim().toLowerCase()]);
      else {
        const colon = trimmed.indexOf(':');
        if (colon > 0)
          lines.push([
            trimmed.slice(0, colon).trim().toLowerCase(),
            trimmed.slice(colon + 1).trim(),
          ]);
      }
    }
  }
  return rules;
}

/** Whether a rule's pattern matches a path: a `*` matches any characters, a `:name` one segment. */
const matches = (pattern, path) => {
  const source = pattern
    .split(/(\*|:[A-Za-z]\w*)/)
    .map((part) => {
      if (part === '*') return '.*';
      if (/^:[A-Za-z]\w*$/.test(part)) return '[^/]+';
      return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    })
    .join('');
  return new RegExp(`^${source}$`).test(path);
};

/**
 * The headers Cloudflare sends with a path, by lowercase name: every rule
 * whose pattern matches applies, in file order; a header set twice is sent
 * once with both values joined by a comma, and `! Name` removes what the
 * rules before it set.
 */
export function effectiveHeaders(text, path) {
  const headers = new Map();
  for (const rule of parseHeaders(text)) {
    if (!matches(rule.pattern, path)) continue;
    for (const [name, value] of rule.lines) {
      if (value === undefined) headers.delete(name);
      else headers.set(name, headers.has(name) ? `${headers.get(name)}, ${value}` : value);
    }
  }
  return headers;
}
