/* eslint-disable no-await-in-loop, no-restricted-syntax */
import assert from 'node:assert/strict';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { ALL_SCHEMA_SQL } from './schema';
import { CooperativeSearch, installSearchTracking } from './cooperativeSearch';
import { indexedMentionPage } from './indexedMentionPage';
import { buildIndexableEvent } from './eventIndexUtils';
import { matchesRecentMention } from '../../notifications/mentions';
import { canSearchMentionNames } from './nameMentionsQuery';
import { upgradeMentionSearchText } from './mentionSearchText';
import type { MentionCursor } from './types';

function fixture() {
  const db = new DatabaseSync(':memory:');
  ALL_SCHEMA_SQL.forEach((sql) => db.exec(sql));
  db.exec("INSERT INTO rooms(room_id,created_at,updated_at) VALUES ('room',0,0),('other',0,0)");
  const query = (sql: string, bind: (string | number | null)[] = []) =>
    db
      .prepare(sql)
      .all(...bind)
      .map(Object.values);
  installSearchTracking(query);
  const engine = new CooperativeSearch(query, async () => {
    /* Deterministic fixture. */
  });
  const insert = (
    id: string,
    ts: number,
    content: Record<string, unknown>,
    sender = 'other',
    roomId = 'room'
  ) => {
    const event = buildIndexableEvent({
      eventId: id,
      roomId,
      sender,
      originServerTs: ts,
      type: 'm.room.message',
      content,
      myUserId: 'me',
    })!;
    db.prepare(
      `INSERT INTO events(event_id,room_id,sender,origin_server_ts,type,content_kind,search_text,
      formatted_body,effective_content_json,mentions_user,created_at,updated_at)
      VALUES (?,?,?,?,'m.room.message','message',?,?,?,?,0,0)`
    ).run(
      id,
      roomId,
      sender,
      ts,
      event.searchText ?? '',
      event.formattedBody ?? null,
      JSON.stringify(content),
      event.mentionsUser ? 1 : 0
    );
  };
  return { db, query, engine, insert };
}

test('automatic mention pages cross empty history and rejected FTS candidates, merge explicit hits and preserve ties', async () => {
  const { db, query, engine, insert } = fixture();
  try {
    for (let i = 0; i < 1800; i += 1)
      insert(
        `$${String(i).padStart(4, '0')}`,
        Math.floor(i / 3),
        {
          body: i % 101 === 0 ? 'Hộ' : 'Ho',
          ...(i % 89 === 0 ? { 'm.mentions': { user_ids: ['me'] } } : {}),
        },
        i % 43 === 0 ? 'me' : 'other'
      );
    insert('$elsewhere', 9999, { body: 'Hộ' }, 'other', 'other');
    insert('$html', 9998, {
      body: 'fallback',
      format: 'org.matrix.custom.html',
      formatted_body: '<img src="mxc://a/b" alt="Hộ" />',
    });
    insert('$encoded', 9997, {
      body: 'fallback',
      format: 'org.matrix.custom.html',
      formatted_body: '<a href="https://matrix.to/#/%6De">person</a>',
    });
    const names = ['Hộ'];
    const expected = query(
      'SELECT event_id,effective_content_json,sender FROM events WHERE room_id=? ORDER BY origin_server_ts DESC,event_id DESC',
      ['room']
    )
      .filter(
        (row) => row[2] !== 'me' && matchesRecentMention(JSON.parse(row[1] as string), 'me', names)
      )
      .map((row) => row[0]);
    const actual: string[] = [];
    let cursor: MentionCursor | undefined;
    for (;;) {
      const page = await indexedMentionPage(query, engine, 'room', 'me', names, 7, cursor);
      actual.push(...page.mentions.map((row) => row.eventId));
      assert.ok(actual.length <= expected.length);
      if (!page.hasMore) break;
      assert.equal(page.mentions.length, 7);
      cursor = page.cursor;
    }
    assert.deepEqual(actual, expected);
    assert.equal(new Set(actual).size, actual.length);
    const explicitOnly = await indexedMentionPage(query, engine, 'room', 'me', [], 100);
    assert.ok(explicitOnly.mentions.length > 0);
    assert.ok(!explicitOnly.mentions.some((row) => row.eventId === '$html'));
  } finally {
    db.close();
  }
});

test('existing formatted messages gain visible-text candidates without clearing history', async () => {
  const { db, query, engine, insert } = fixture();
  try {
    insert('alt', 2, {
      body: 'Bobby',
      format: 'org.matrix.custom.html',
      formatted_body: '<img src="mxc://a/b" alt="Bob" />',
    });
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', 'me', ['Bob'])).mentions.map(
        (row) => row.eventId
      ),
      ['alt']
    );
    insert('blocks', 1, {
      body: 'different fallback',
      format: 'org.matrix.custom.html',
      formatted_body: 'before<div>Bob</div>',
    });
    // Reproduce the old extraction, which omitted alt and the opening block boundary.
    db.exec(
      "UPDATE events SET search_text=CASE WHEN event_id='alt' THEN 'bobby' ELSE 'beforebob' END"
    );
    upgradeMentionSearchText(
      query,
      (sql, bind = []) => {
        db.prepare(sql).run(...bind);
      },
      'me'
    );
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', 'me', ['Bob'])).mentions.map(
        (row) => row.eventId
      ),
      ['alt', 'blocks']
    );
    assert.equal(query('SELECT COUNT(*) FROM events')[0][0], 2);
    const texts = query('SELECT search_text FROM events ORDER BY event_id');
    upgradeMentionSearchText(
      query,
      (sql, bind = []) => {
        db.prepare(sql).run(...bind);
      },
      'me'
    );
    assert.deepEqual(query('SELECT search_text FROM events ORDER BY event_id'), texts);
  } finally {
    db.close();
  }
});

test('migration restores plaintext before ordinary quotations without clearing search fields', async () => {
  const { db, query, engine, insert } = fixture();
  try {
    insert('plain', 1, { body: 'Bob\n> <x> y\n\nz' });
    // The old unanchored reply stripper removed the beginning of this message.
    db.exec("UPDATE events SET search_text='y z'");
    upgradeMentionSearchText(
      query,
      (sql, bind = []) => {
        db.prepare(sql).run(...bind);
      },
      'me'
    );
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', 'me', ['Bob'])).mentions.map(
        (row) => row.eventId
      ),
      ['plain']
    );
    assert.ok((query('SELECT search_text FROM events')[0][0] as string).startsWith('y z '));
  } finally {
    db.close();
  }
});

test('migration resumes after a failed transaction without losing earlier repaired batches', () => {
  const { db, query, insert } = fixture();
  try {
    for (let i = 0; i < 4300; i += 1) insert(String(i), i, { body: 'Bob' });
    db.exec("UPDATE events SET search_text='bobby'");
    let writes = 0;
    assert.throws(
      () =>
        upgradeMentionSearchText(
          query,
          (sql, bind = []) => {
            if (sql.startsWith('UPDATE events')) {
              writes += 1;
              if (writes === 4098) throw new Error('Interrupted migration');
            }
            db.prepare(sql).run(...bind);
          },
          'me'
        ),
      /Interrupted migration/
    );
    const count = () => query("SELECT COUNT(*) FROM events_fts WHERE events_fts MATCH 'bob'")[0][0];
    assert.equal(count(), 4096);
    upgradeMentionSearchText(
      query,
      (sql, bind = []) => {
        db.prepare(sql).run(...bind);
      },
      'me'
    );
    assert.equal(count(), 4300);
    assert.equal(query('SELECT COUNT(*) FROM events')[0][0], 4300);
  } finally {
    db.close();
  }
});

test('HTML attributes, reply quotes, diacritic false positives and own messages are rejected; Unicode names survive', async () => {
  const { db, query, engine, insert } = fixture();
  try {
    insert('href', 10, {
      body: 'Bob',
      format: 'org.matrix.custom.html',
      formatted_body: '<a href="https://Bob.invalid">other</a>',
    });
    insert('reply', 9, {
      body: 'Bob',
      format: 'org.matrix.custom.html',
      formatted_body: '<mx-reply>Bob</mx-reply>other',
    });
    insert('own', 8, { body: 'Bob' }, 'me');
    insert('substring', 7, { body: 'Bobby' });
    insert('literal', 6, { body: 'Bob' });
    insert('unicode', 5, { body: 'Hộ ᲒᲘᲝᲠᲒᲘ 한'.normalize('NFD') });
    insert('symbol', 4, { body: '🦊' });
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', 'me', ['Bob'])).mentions.map(
        (row) => row.eventId
      ),
      ['literal']
    );
    for (const name of ['Hộ', 'გიორგი', '한'])
      assert.deepEqual(
        (await indexedMentionPage(query, engine, 'room', 'me', [name])).mentions.map(
          (row) => row.eventId
        ),
        ['unicode']
      );
    assert.equal(canSearchMentionNames(['Bob', '🦊']), false);
    // Modern JS letters that remain separator marks in unicode61 must scan too.
    for (const name of ['ᦱ', '\u19c0', '\u19c8', '\u1cf2']) {
      assert.equal(canSearchMentionNames(['Bob', name]), false);
      assert.equal(matchesRecentMention({ body: name }, 'me', [name]), true);
      await assert.rejects(indexedMentionPage(query, engine, 'room', 'me', [name]), /history scan/);
    }
    await assert.rejects(indexedMentionPage(query, engine, 'room', 'me', ['🦊']), /history scan/);
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', 'me', ['absent'])).mentions,
      []
    );
  } finally {
    db.close();
  }
});

test('verified candidate traversal yields and cancels without returning a partial page', async () => {
  const { db, query, insert } = fixture();
  try {
    for (let i = 0; i < 1100; i += 1) insert(String(i), i, { body: 'Ho' });
    const controller = new AbortController();
    let yields = 0;
    const engine = new CooperativeSearch(query, async () => {
      yields += 1;
      controller.abort();
    });
    await assert.rejects(
      indexedMentionPage(query, engine, 'room', 'me', ['Hộ'], 20, undefined, controller.signal),
      { name: 'AbortError' }
    );
    assert.ok(yields > 0);
  } finally {
    db.close();
  }
});

test('migration restores HTML-encoded legacy explicit mentions for an existing account', async () => {
  const { db, query, engine, insert } = fixture();
  try {
    insert('encoded', 1, {
      body: 'person',
      format: 'org.matrix.custom.html',
      formatted_body: '<a href="https://matrix.to/#/&#64;me&#58;test">person</a>',
    });
    db.exec('UPDATE events SET mentions_user=0');
    upgradeMentionSearchText(
      query,
      (sql, bind = []) => {
        db.prepare(sql).run(...bind);
      },
      '@me:test'
    );
    assert.deepEqual(
      (await indexedMentionPage(query, engine, 'room', '@me:test', [])).mentions.map(
        (row) => row.eventId
      ),
      ['encoded']
    );
  } finally {
    db.close();
  }
});
