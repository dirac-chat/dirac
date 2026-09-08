import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { mentionCandidateFilter } from './nameMentionsQuery';
import {
  CREATE_FTS_TABLE,
  CREATE_FTS_TRIGGER_INSERT,
  CREATE_INDEX_EVENTS_MENTIONS,
} from './schema';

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
