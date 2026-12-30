import assert from 'node:assert/strict';
import test from 'node:test';
import { EventSummary, JsonValue, RoomThread } from '../../backend/protocol.gen';
import { getThreadPreview, getThreadTitle } from './threadPreview';

const threadOf = (eventType: string, content: JsonValue): RoomThread => {
  const event = {
    eventId: '$root',
    sender: '@ada:example.org',
    ts: 1,
    body: { t: 'other', eventType, content },
    local: false,
    failed: false,
  } as EventSummary;
  return { rootId: '$root', root: event, latest: event, ts: 1 } as RoomThread;
};

test('a thread names the poll it starts with by its question, in both forms', () => {
  const unstable = {
    'org.matrix.msc3381.poll.start': {
      question: { 'org.matrix.msc1767.text': 'Lunch?' },
      answers: [],
    },
  };
  const stable = { 'm.poll': { question: { 'm.text': [{ body: 'Lunch?' }] }, answers: [] } };
  assert.equal(getThreadTitle(threadOf('org.matrix.msc3381.poll.start', unstable)), 'Poll: Lunch?');
  assert.equal(getThreadTitle(threadOf('m.poll.start', stable)), 'Poll: Lunch?');
});

test('a thread with unusual content has a line too', () => {
  const start = 'org.matrix.msc3381.poll.start';
  const question = (text: JsonValue) => ({
    [start]: { question: { 'org.matrix.msc1767.text': text }, answers: [] },
  });
  [
    null,
    'words',
    {},
    { [start]: null },
    question({ toString: 1, valueOf: 1 }),
    question([]),
  ].forEach((content) => assert.equal(getThreadTitle(threadOf(start, content)), 'Poll'));
  [null, [], 7, { msgtype: 'm.image', body: { toString: 1 }, filename: 5 }].forEach((content) =>
    assert.match(
      getThreadPreview(threadOf('m.room.message', content)),
      /^(Encrypted message|Image)$/
    )
  );
});
