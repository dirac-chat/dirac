import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventItem } from '../../backend/protocol.gen';
import { mergeMentionPage } from './useRoomMentions';

const mention = (eventId: string, ts: number, text = 'hello'): EventItem =>
  ({
    id: eventId,
    eventId,
    ts,
    sender: '@alex:example.org',
    body: { text },
  } as unknown as EventItem);

const ids = (list: EventItem[]) => list.map((m) => m.eventId);

test('a page merges in newest first, an edited message replacing its old form', () => {
  const gone = new Set<string>();
  const first = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1), mention('$b', 2)], gone: [] },
    false
  );
  assert.deepEqual(ids(first), ['$b', '$a']);
  const edited = mention('$a', 1, 'hello again');
  const next = mergeMentionPage(first, gone, { mentions: [edited], gone: [] }, false);
  assert.deepEqual(ids(next), ['$b', '$a']);
  assert.equal(next[1], edited);
});

test('a message a newer page has as gone leaves, and an older page does not bring it back', () => {
  const gone = new Set<string>();
  const found = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1), mention('$b', 2)], gone: [] },
    false
  );
  const after = mergeMentionPage(
    found,
    gone,
    { mentions: [mention('$c', 3)], gone: ['$a'] },
    false
  );
  assert.deepEqual(ids(after), ['$c', '$b']);
  const older = mergeMentionPage(
    after,
    gone,
    { mentions: [mention('$a', 1), mention('$z', 0)], gone: [] },
    true
  );
  assert.deepEqual(ids(older), ['$c', '$b', '$z']);
});

test('a message edited back to mention the user comes back from a newer page', () => {
  const gone = new Set(['$a']);
  const back = mergeMentionPage(
    [],
    gone,
    { mentions: [mention('$a', 1, 'hi again')], gone: [] },
    false
  );
  assert.deepEqual(ids(back), ['$a']);
  assert.equal(gone.has('$a'), false);
});
