/* eslint-disable no-restricted-syntax */
import { getNotificationText } from '../../notifications/matching';
import { hasExplicitUserMention } from '../../notifications/mentions';
import { normalizeIndexText } from './searchText';

type Value = string | number | null;
export function includeMentionSearchText(
  searchText: string,
  content: Record<string, unknown>
): string {
  const visible = normalizeIndexText(getNotificationText(content));
  // Substring containment is insufficient: alt="Bob" with fallback "Bobby"
  // must add a separate bob token. A complete appended stream is idempotent.
  return !visible || searchText === visible || searchText.endsWith(` ${visible}`)
    ? searchText
    : `${searchText} ${visible}`.trim();
}

// Older extraction omitted image alt text, block boundaries and some plaintext
// before quotations. Append the canonical stream once for all message formats;
// never remove existing search fields. FTS remains a superset of the matcher.
export function upgradeMentionSearchText(
  query: (sql: string, bind: Value[]) => Value[][],
  run: (sql: string, bind?: Value[]) => void,
  userId: string
) {
  let cursor = 0;
  for (;;) {
    let exhausted = false;
    run('BEGIN');
    try {
      // Keep JSON hydration small while amortizing persistent-storage commits.
      for (let batch = 0; batch < 16; batch += 1) {
        const rows = query(
          `SELECT rowid,search_text,effective_content_json,mentions_user FROM events
          WHERE rowid>? ORDER BY rowid LIMIT 256`,
          [cursor]
        );
        if (rows.length === 0) {
          exhausted = true;
          break;
        }
        for (const row of rows) {
          const content = JSON.parse(row[2] as string) as Record<string, unknown>;
          const text = includeMentionSearchText((row[1] as string) ?? '', content);
          const mentions = hasExplicitUserMention(content, userId) ? 1 : row[3];
          if (text !== row[1] || mentions !== row[3])
            run('UPDATE events SET search_text=?,mentions_user=? WHERE rowid=?', [
              text,
              mentions,
              row[0],
            ]);
        }
        cursor = rows[rows.length - 1][0] as number;
      }
      run('COMMIT');
    } catch (error) {
      run('ROLLBACK');
      throw error;
    }
    if (exhausted) break;
  }
}
