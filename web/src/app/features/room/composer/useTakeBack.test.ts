import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { MediaOutboxEntry } from '../../../state/outbox';
import type { TUploadItem } from '../../../state/room/roomInputDrafts';
import { line } from '../../../../../tests/support/slateEditor';
import { filesLeft, replyLeft, threadOf, writtenIn } from './useTakeBack';

const item = (name: string): TUploadItem => {
  const file = new File([name], name);
  return {
    id: name,
    file,
    originalFile: file,
    metadata: { markedAsSpoiler: true },
    animatedImage: { animated: true } as TUploadItem['animatedImage'],
    animatedThumbnail: { status: 'queued' },
  };
};
const reply = { userId: '@ada:example.org', eventId: '$one', body: 'Question' };
const entry = (of: Partial<MediaOutboxEntry>) =>
  ({ items: [], issued: 0, ...of } as MediaOutboxEntry);

test('words come back as they were written, or from their text', () => {
  const draftFragment = [line('As it was')];
  assert.equal(writtenIn(entry({ draftFragment, caption: { body: 'other' } })), draftFragment);
  assert.deepEqual(writtenIn(entry({ caption: { body: 'One\nTwo' } })), [line('One'), line('Two')]);
  assert.deepEqual(writtenIn(entry({})), []);
});

test('files that have not left come back as new ones', () => {
  const left = filesLeft(entry({ items: [item('a'), item('b')], issued: 1 }));
  assert.equal(left.length, 1);
  assert.equal((left[0].file as File).name, 'b');
  assert.notEqual(left[0].id, 'b');
  assert.equal(left[0].animatedImage, undefined);
  assert.equal(left[0].animatedThumbnail.status, 'idle');
  assert.equal(left[0].metadata.markedAsSpoiler, true);
});

test('the reply comes back unless a file took it along', () => {
  const items = [item('a'), item('b')];
  assert.equal(replyLeft(entry({ items, replyTo: reply })), reply);
  assert.equal(replyLeft(entry({ items, replyTo: reply, issued: 1 })), undefined);
  // It goes with the words, which come last.
  assert.equal(
    replyLeft(entry({ items, replyTo: reply, issued: 1, caption: { body: 'x' } })),
    reply
  );
  // All that an older version wrote down.
  const text = { content: {}, replyTo: '$old' };
  assert.deepEqual(replyLeft(entry({ text, threadId: '$root' })), {
    eventId: '$old',
    body: '',
    threadRoot: '$root',
  });
});

test('a message goes back to where it was written', () => {
  assert.equal(threadOf(entry({ draftThreadId: null }), undefined), undefined);
  assert.equal(threadOf(entry({ draftThreadId: null }), '$other'), undefined);
  const inThread = entry({ draftThreadId: '$root', threadId: '$root' });
  assert.equal(threadOf(inThread, undefined), '$root');
  // A reply into a thread opens it, and goes back to it while it is open.
  const intoThread = entry({ draftThreadId: null, threadId: '$root' });
  assert.equal(threadOf(intoThread, '$root'), '$root');
  assert.equal(threadOf(intoThread, undefined), undefined);
  assert.equal(threadOf(intoThread, '$other'), undefined);
  // An older version did not write down where it was written.
  assert.equal(threadOf(entry({ threadId: '$root' }), undefined), '$root');
});
