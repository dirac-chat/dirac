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
  return !visible || searchText.includes(visible) ? searchText : `${searchText} ${visible}`.trim();
}

// Existing formatted-message extraction omitted image alt text and some block
// boundaries. Append the canonical visible stream once; never remove old search
// fields. Trigger-maintained FTS then remains a superset of the exact matcher.
export function upgradeMentionSearchText(
  query: (sql: string, bind: Value[]) => Value[][],
  run: (sql: string, bind?: Value[]) => void,
  userId: string
) {
  let cursor = 0;
  for (;;) {
    const rows = query(
      `SELECT rowid,search_text,effective_content_json,mentions_user FROM events
      WHERE rowid>? AND formatted_body IS NOT NULL ORDER BY rowid LIMIT 256`,
      [cursor]
    );
    if (rows.length === 0) break;
    run('BEGIN');
    try {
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
      run('COMMIT');
    } catch (error) {
      run('ROLLBACK');
      throw error;
    }
    cursor = rows[rows.length - 1][0] as number;
  }
}
