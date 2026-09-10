import { normalizeIndexText } from './searchText';

// unicode61 uses Unicode 6.1 categories. These marks were later reclassified as
// letters, so JavaScript accepts them as L/N but SQLite emits no token for them.
const hasFtsNameToken = (name: string): boolean =>
  /[\p{L}\p{N}]/u.test(
    normalizeIndexText(name).replace(/[\u19b0-\u19c0\u19c8-\u19c9\u1cf2-\u1cf3]/gu, '')
  );

// If any requested name has no searchable literal, scan the full visible text
// instead of silently omitting that name while searching the others.
export const canSearchMentionNames = (names: string[]): boolean => names.every(hasFtsNameToken);

/** FTS candidates are a superset; visible-text matching verifies them before display. */
export const nameMentionFtsQuery = (names: string[]): string =>
  [...new Set(names.map((name) => normalizeIndexText(name).trim()).filter(hasFtsNameToken))]
    .map((name) => `"${name.replace(/"/g, '""')}"`)
    .join(' OR ');

export const mentionCandidateFilter = (roomId: string, names: string[] = []) => {
  const fts = nameMentionFtsQuery(names);
  return fts
    ? {
        where: `rowid IN (
      SELECT rowid FROM events WHERE room_id = ? AND mentions_user = 1
      UNION
      SELECT e.rowid FROM events e JOIN events_fts ON events_fts.rowid = e.rowid
      WHERE e.room_id = ? AND events_fts MATCH ?
    )`,
        bind: [roomId, roomId, fts],
      }
    : { where: 'room_id = ? AND mentions_user = 1', bind: [roomId] };
};
