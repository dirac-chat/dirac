import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ALL_SCHEMA_SQL } from './schema';
import { installSearchTracking } from './cooperativeSearch';
import { readMentionBatch } from './localMentionScan';
import {
  advanceIndexedMentions,
  emptyIndexedMentionProgress,
  reopenIndexedMentions,
} from './indexedMentionScanner';
import { matchesRecentMention } from '../../notifications/mentions';

test('indexed name scans preserve whole-word semantics, refresh heads, resume, and revalidate edited results', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    const query = (sql: string, bind: (string | number)[] = []) =>
      db
        .prepare(sql)
        .all(...bind)
        .map(Object.values);
    ALL_SCHEMA_SQL.forEach((sql) => db.exec(sql));
    installSearchTracking(query);
    db.exec("INSERT INTO rooms(room_id,created_at,updated_at) VALUES ('room',0,0)");
    const insert = (id: string, ts: number, body: string, sender = 'other') => {
      db.prepare(
        `INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,effective_content_json,created_at,updated_at)
        VALUES (?,'room',?,?,'m.room.message','message',?,0,0)`
      ).run(id, sender, ts, JSON.stringify({ body }));
    };
    insert('a', 1, 'bob');
    insert('b', 2, 'bobby');
    insert('c', 3, 'BOB');
    insert('d', 4, 'bob', 'me');
    const advance = (state: ReturnType<typeof emptyIndexedMentionProgress>, active = () => true) =>
      advanceIndexedMentions(
        state,
        async (cursor, newer, version, scannedFrom) =>
          readMentionBatch(query, 'session', 'room', 2, cursor, newer, version, scannedFrom),
        (content) => matchesRecentMention(content, 'me', ['bob']),
        'me',
        active
      );
    let state = (await advance(emptyIndexedMentionProgress()))!;
    assert.deepEqual(
      state.mentions.map((row) => row.eventId),
      ['c']
    );
    assert.equal(state.scanned, 2);
    state = (await advance(reopenIndexedMentions(state)))!;
    assert.equal(state.scanned, 2); // A reopen does not extend deeper history.
    state = (await advance(state))!;
    assert.equal(state.scanned, 4);
    assert.deepEqual(
      state.mentions.map((row) => row.eventId),
      ['c', 'a']
    );
    assert.equal(state.hasOlder, false);
    insert('e', 5, 'bob');
    insert('f', 6, 'bob');
    insert('g', 7, 'bob');
    state = (await advance(reopenIndexedMentions(state)))!;
    assert.equal(state.refreshing, true);
    assert.equal(state.scanned, 6);
    state = (await advance(reopenIndexedMentions(state)))!;
    assert.equal(state.scanned, 6); // Reopening a partially refreshed head never double counts it.
    state = (await advance(state))!;
    assert.equal(state.scanned, 7);
    assert.equal(state.refreshing, false);
    assert.equal(state.hasOlder, false);
    assert.equal(state.head?.eventId, 'g');
    insert('backfilled', 0, 'bob');
    state = (await advance(reopenIndexedMentions(state)))!;
    assert.equal(state.hasOlder, true);
    assert.equal(state.scanned, 7);
    state = (await advance(state))!;
    assert.equal(state.mentions[state.mentions.length - 1]?.eventId, 'backfilled');
    assert.equal(state.hasOlder, false);
    assert.equal(await advance(state, () => false), undefined);
    db.prepare('UPDATE events SET effective_content_json=? WHERE event_id=?').run(
      JSON.stringify({ body: 'not a mention' }),
      'g'
    );
    state = (await advance(reopenIndexedMentions(state)))!;
    assert.equal(state.scanned, 2);
    assert.deepEqual(
      state.mentions.map((row) => row.eventId),
      ['f']
    );
  } finally {
    db.close();
  }
});
