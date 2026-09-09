/** Keep FTS candidates consistent with JavaScript's Unicode case matching. */
export const normalizeIndexText = (text: string): string => text.normalize('NFC').toLowerCase();

/** Preserve FTS operators and column syntax while normalizing search literals. */
export const normalizeIndexQuery = (text: string): string =>
  text.replace(/"(?:[^"]|"")*"|[^\s"():*^+]+/gu, (token) =>
    ['AND', 'OR', 'NOT', 'NEAR'].includes(token) ? token : normalizeIndexText(token)
  );
