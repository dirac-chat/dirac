/** Keep FTS candidates consistent with JavaScript's Unicode case matching. */
export const normalizeIndexText = (text: string): string =>
  text
    .normalize('NFC')
    .toLowerCase()
    // Case conversion can introduce a newly composable sequence (e.g. Greek Υ̓).
    .normalize('NFC')
    // unicode61 can treat newer emoji/symbols as letters. Retain them as tokens,
    // but give adjacent names the boundaries used by JavaScript's word matcher.
    .replace(/([^\p{L}\p{N}\p{M}_\p{ASCII}])/gu, ' $1 ')
    .replace(/\s+/gu, ' ')
    .trim();

/** Preserve FTS operators and column syntax while normalizing search literals. */
export const normalizeIndexQuery = (text: string): string =>
  text.replace(/"(?:[^"]|"")*"|[^\s"():*^+]+/gu, (token) => {
    if (['AND', 'OR', 'NOT', 'NEAR'].includes(token)) return token;
    const normalized = normalizeIndexText(token);
    // Boundary insertion must preserve a bare literal's adjacency, rather than
    // changing it into an implicit AND across unrelated parts of the message.
    return !token.startsWith('"') && normalized.includes(' ') ? `"${normalized}"` : normalized;
  });
