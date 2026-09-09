/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { CooperativeSearch, installSearchTracking } from './cooperativeSearch';
import { ALL_SCHEMA_SQL } from './schema';
import { buildSearchFilter } from './searchFilters';
import { readMentionBatch } from './localMentionScan';
import type { SearchOptions } from './types';

function setup() {
  const db = new DatabaseSync(':memory:');
  const query = (sql: string, bind: (string | number)[] = []) =>
    db
      .prepare(sql)
      .all(...bind)
      .map(Object.values);
  ALL_SCHEMA_SQL.forEach((sql) => db.exec(sql));
  db.exec(`INSERT INTO rooms(room_id,created_at,updated_at) VALUES ('a',0,0),('b',0,0);
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i<1300)
    INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,search_text,
      effective_content_json,mentions_user,has_url,msgtype,created_at,updated_at)
    SELECT printf('$%04d',i), CASE WHEN i%3=0 THEN 'b' ELSE 'a' END, 'user'||(i%10),
      i/10, 'm.room.message','message',CASE WHEN i%101=0 THEN 'rare common' ELSE 'common' END,
      json_object('body', 'hello '||i), i%2, i%5=0, CASE WHEN i%5=0 THEN 'm.image' ELSE 'm.text' END,0,0 FROM n;`);
  installSearchTracking(query);
  return { db, query };
}

function reference(
  query: ReturnType<typeof setup>['query'],
  options: SearchOptions,
  order = 'recent'
) {
  const filter = buildSearchFilter(options);
  const from = filter.useFullTextSearch
    ? 'events e JOIN events_fts ON events_fts.rowid=e.rowid'
    : 'events e';
  const sort =
    order === 'oldest'
      ? 'e.origin_server_ts ASC,e.event_id ASC'
      : 'e.origin_server_ts DESC,e.event_id DESC';
  return query(
    `SELECT e.rowid,e.origin_server_ts,e.event_id FROM ${from} WHERE ${filter.where}
    ORDER BY ${order === 'rank' && filter.useFullTextSearch ? 'bm25(events_fts),' : ''}${sort}`,
    filter.bind
  );
}

test('all pages and exact counts agree with SQL across terms, room scopes, ties and facets', async () => {
  const { db, query } = setup();
  try {
    db.exec(`INSERT INTO event_mentions SELECT event_id,room_id,'target' FROM events WHERE rowid%7=0;
      INSERT INTO event_urls SELECT event_id,'https://example.org/'||rowid,'example.org' FROM events WHERE rowid%9=0;
      INSERT INTO event_reactions SELECT 'r'||rowid,room_id,event_id,'reactor',0,'unicode','u:heart','heart',NULL FROM events WHERE rowid%11=0;
      INSERT INTO event_reaction_summary SELECT event_id,room_id,'unicode','u:heart','heart',NULL,1,0 FROM events WHERE rowid%11=0;`);
    const engine = new CooperativeSearch(query, async () => {
      /* Synchronous SQL correctness fixture. */
    });
    const options: SearchOptions[] = [
      { roomIds: ['a', 'b'], query: 'common' },
      { roomIds: ['a'], query: 'rare' },
      { roomIds: ['a'], query: 'absent' },
      { roomIds: ['b'], query: '' },
      { roomIds: [], query: 'common' },
      { roomIds: ['a', 'b'], query: 'common', senders: ['user1'], afterTs: 20, beforeTs: 100 },
      { roomIds: ['a'], query: 'common', mentionedUser: true, mentionedUserIds: ['target'] },
      { roomIds: ['a', 'b'], query: 'common', domains: ['example.org'], hasTypes: ['image'] },
      { roomIds: ['a', 'b'], query: 'common', reactions: { predicates: [{ sender: 'reactor' }] } },
      {
        roomIds: ['a', 'b'],
        query: 'common',
        reactions: { predicates: [{ reactions: [{ canonicalKey: 'u:heart' }] }] },
      },
    ];
    for (const filters of options) {
      for (const orderBy of ['recent', 'oldest', 'rank']) {
        const expected = reference(query, filters, orderBy);
        const actual: number[] = [];
        let pageToken: string | undefined;
        for (;;) {
          const page = await engine.page({ ...filters, orderBy, limit: 20, pageToken });
          actual.push(...page.ids);
          if (!page.hasMore) break;
          assert.equal(page.ids.length, 20);
          assert.ok(actual.length <= expected.length);
          const last = query('SELECT origin_server_ts,event_id FROM events WHERE rowid=?', [
            page.ids[page.ids.length - 1],
          ])[0];
          pageToken =
            orderBy === 'rank' && filters.query
              ? String(actual.length)
              : JSON.stringify({ ts: last[0], eventId: last[1] });
        }
        assert.deepEqual(
          actual,
          expected.map((row) => row[0]),
          JSON.stringify({ filters, orderBy })
        );
      }
      assert.equal(await engine.count(filters), reference(query, filters).length);
    }
  } finally {
    db.close();
  }
});

test('count yields to pages, reconciles concurrent writes and cleans up on cancellation', async () => {
  const { db, query } = setup();
  try {
    let yields = 0;
    let pageServed = false;
    const engine = new CooperativeSearch(query, async () => {
      yields += 1;
      if (yields === 3) {
        db.exec(`UPDATE events SET search_text='removed' WHERE rowid=1;
          DELETE FROM events WHERE rowid=2;
          UPDATE events SET room_id='b' WHERE rowid=4;
          UPDATE events SET search_text='rare common' WHERE rowid=5;
          INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,search_text,effective_content_json,created_at,updated_at)
          VALUES ('new','a','user',999,'m.room.message','message','common','{}',0,0);`);
        const pageEngine = new CooperativeSearch(query, async () => {
          /* Synchronous SQL correctness fixture. */
        });
        assert.equal(
          (await pageEngine.page({ roomIds: ['a'], query: 'rare', limit: 20 })).ids.length,
          9
        );
        pageServed = true;
      }
    });
    const options = { roomIds: ['a'], query: 'common' };
    assert.equal(await engine.count(options), reference(query, options).length);
    assert.equal(pageServed, true);
    assert.equal(query('SELECT active FROM search_tracking')[0][0], 0);
    assert.equal(query('SELECT COUNT(*) FROM search_changes')[0][0], 0);
    const controller = new AbortController();
    const cancelled = new CooperativeSearch(query, async () => controller.abort());
    await assert.rejects(cancelled.count(options, controller.signal), { name: 'AbortError' });
    assert.equal(query('SELECT active FROM search_tracking')[0][0], 0);
    assert.equal(query('SELECT COUNT(*) FROM search_changes')[0][0], 0);
  } finally {
    db.close();
  }
});

test('count reconciles facet changes in already visited rows', async () => {
  const { db, query } = setup();
  try {
    db.exec("INSERT INTO event_urls VALUES ('$0001','https://example.org','example.org')");
    let yields = 0;
    const engine = new CooperativeSearch(query, async () => {
      yields += 1;
      if (yields === 3)
        db.exec(
          "DELETE FROM event_urls WHERE event_id='$0001'; INSERT INTO event_urls VALUES ('$0002','https://example.org','example.org')"
        );
    });
    const options = { roomIds: ['a', 'b'], query: 'common', domains: ['example.org'] };
    assert.equal(await engine.count(options), reference(query, options).length);
  } finally {
    db.close();
  }
});

test('local mention batches page timestamp ties and invalidate edits, old inserts and rebuild sessions', () => {
  const { db, query } = setup();
  try {
    let batch = readMentionBatch(query, 'session', 'a', 100);
    const { version } = batch;
    const ids = batch.rows.map((row) => row.eventId);
    while (batch.hasMore) {
      batch = readMentionBatch(query, 'session', 'a', 100, batch.cursor, undefined, version);
      ids.push(...batch.rows.map((row) => row.eventId));
    }
    assert.equal(new Set(ids).size, ids.length);
    assert.equal(ids.length, 867);
    db.exec(
      'UPDATE events SET effective_content_json=\'{"body":"edited"}\' WHERE event_id=\'$0001\''
    );
    assert.equal(
      readMentionBatch(query, 'session', 'a', 100, batch.cursor, undefined, version).reset,
      true
    );
    const next = readMentionBatch(query, 'session', 'a', 100);
    assert.equal(
      readMentionBatch(query, 'other-session', 'a', 100, next.cursor, undefined, next.version)
        .reset,
      true
    );
    db.exec(`INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,effective_content_json,created_at,updated_at)
      VALUES ('old','a','user',1,'m.room.message','message','{}',0,0)`);
    assert.equal(
      readMentionBatch(query, 'session', 'a', 100, next.cursor, undefined, next.version).reset,
      true
    );
  } finally {
    db.close();
  }
});
