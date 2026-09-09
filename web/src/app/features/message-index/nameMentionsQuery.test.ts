import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mentionCandidateFilter } from './nameMentionsQuery';
import {
  CREATE_FTS_TABLE,
  CREATE_FTS_TRIGGER_INSERT,
  CREATE_FTS_TRIGGER_UPDATE,
  CREATE_INDEX_EVENTS_MENTIONS,
} from './schema';
import { buildIndexableEvent } from './eventIndexUtils';
import { normalizeIndexedSearchText } from './normalizeSearchIndex';
import { matchesRecentMention } from '../../notifications/mentions';

test('explicit mention query stays indexed; name candidates use FTS, room scope and deduplication', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE events(event_id TEXT, room_id TEXT, mentions_user INTEGER, search_text TEXT)'
    );
    db.exec(CREATE_FTS_TABLE);
    db.exec(CREATE_FTS_TRIGGER_INSERT);
    db.exec(CREATE_INDEX_EVENTS_MENTIONS);
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, ?, ?)');
    insert.run('$explicit', '!room', 1, 'hello');
    insert.run('$both', '!room', 1, 'Test');
    insert.run('$name', '!room', 0, 'Test');
    insert.run('$substring', '!room', 0, 'Testament');
    insert.run('$elsewhere', '!other', 1, 'Test');
    const explicit = mentionCandidateFilter('!room');
    const query = `SELECT event_id FROM events WHERE ${explicit.where}`;
    assert.match(
      JSON.stringify(db.prepare(`EXPLAIN QUERY PLAN ${query}`).all(...explicit.bind)),
      /idx_events_mentions/
    );
    assert.deepEqual(
      db
        .prepare(query)
        .all(...explicit.bind)
        .map((row) => row.event_id)
        .sort(),
      ['$both', '$explicit']
    );
    const names = mentionCandidateFilter('!room', ['Test']);
    assert.deepEqual(
      db
        .prepare(`SELECT event_id FROM events WHERE ${names.where}`)
        .all(...names.bind)
        .map((row) => row.event_id)
        .sort(),
      ['$both', '$explicit', '$name']
    );
    const escaped = mentionCandidateFilter('!room', ['Test" OR "hello']);
    assert.doesNotThrow(() =>
      db.prepare(`SELECT event_id FROM events WHERE ${escaped.where}`).all(...escaped.bind)
    );
  } finally {
    db.close();
  }
});

test('new and existing indexed names agree with live matching across canonical Unicode spellings', () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(
      'CREATE TABLE events(event_id TEXT, room_id TEXT, mentions_user INTEGER, search_text TEXT)'
    );
    db.exec(CREATE_FTS_TABLE);
    db.exec(CREATE_FTS_TRIGGER_INSERT);
    db.exec(CREATE_FTS_TRIGGER_UPDATE);
    const insert = db.prepare('INSERT INTO events VALUES (?, ?, 0, ?)');
    const names = ['Μάνος', 'Hộ', '한'];
    names.forEach((name, i) => {
      const body = name.normalize('NFD');
      assert.equal(matchesRecentMention({ body }, '@me:example.org', [name]), true);
      const indexed = buildIndexableEvent({
        eventId: `$new${i}`,
        roomId: '!room',
        sender: '@other:example.org',
        originServerTs: 1,
        type: 'm.room.message',
        content: { msgtype: 'm.text', body },
        myUserId: '@me:example.org',
      });
      insert.run(`$new${i}`, '!room', indexed?.searchText ?? '');
      insert.run(`$old${i}`, '!room', body); // A pre-migration row.
    });
    for (let i = 0; i < 1001; i += 1) insert.run(`$ascii${i}`, '!room', 'unchanged');
    let writes = 0;
    db.exec('BEGIN');
    normalizeIndexedSearchText(
      (sql, bind) =>
        db
          .prepare(sql)
          .all(...bind)
          .map((row) => Object.values(row) as (string | number | null)[]),
      (sql, bind) => {
        writes += 1;
        db.prepare(sql).run(...bind);
      }
    );
    db.exec('COMMIT');
    assert.equal(writes, 3);
    names.forEach((name, i) => {
      [name, name.normalize('NFD')].forEach((query) => {
        const filter = mentionCandidateFilter('!room', [query]);
        assert.deepEqual(
          db
            .prepare(`SELECT event_id FROM events WHERE ${filter.where} ORDER BY event_id`)
            .all(...filter.bind)
            .map((row) => row.event_id),
          [`$new${i}`, `$old${i}`]
        );
      });
    });
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM events').get()?.n, 1007);
  } finally {
    db.close();
  }
});
