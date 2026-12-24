import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventItem } from '../../../../backend/protocol.gen';
import { MATRIX_SPOILER_PROPERTY_NAME } from '../../../../types/matrix/common';
import { getMessageEmojis, quotedEvent, stickerOf } from './messageEmojis';
import { getEventDisplayBody } from '../../../utils/room';
import { previewOfItem } from '../../../components/message/eventPreviewText';

const message = (formattedBody: string): EventItem => ({
  id: 'item-1',
  eventId: '$message',
  sender: '@other:example.org',
  ts: 1_700_000_000_000,
  isOwn: false,
  editable: false,
  senderNameAmbiguous: false,
  edited: false,
  previousContents: [],
  canReply: true,
  highlighted: false,
  body: {
    t: 'message',
    eventType: 'm.room.message',
    content: {
      msgtype: 'm.text',
      body: ':cat: :dog:',
      format: 'org.matrix.custom.html',
      formatted_body: formattedBody,
    },
  },
  reactions: [],
  receipts: [],
});

test('a message yields each custom emoji of its own text once', () => {
  const emojis = getMessageEmojis(
    message(
      '<mx-reply><img data-mx-emoticon src="mxc://example.org/quoted" alt=":quoted:"></mx-reply>' +
        '<p><img data-mx-emoticon src="mxc://example.org/cat" alt=":cat:"> and ' +
        '<img data-mx-emoticon src="mxc://example.org/dog" title=":dog:"></p>' +
        '<img data-mx-emoticon src="mxc://example.org/cat" alt=":cat:">' +
        '<img src="mxc://example.org/picture" alt=":picture:">' +
        '<img data-mx-emoticon src="https://example.org/remote" alt=":remote:">'
    )
  );
  assert.deepEqual(emojis, [
    { mxc: 'mxc://example.org/cat', shortcode: 'cat' },
    { mxc: 'mxc://example.org/dog', shortcode: 'dog' },
  ]);
});

test('a sticker tells where it is, who sent it and whether as a spoiler', () => {
  const sticker = (content: Record<string, string | boolean | object>): EventItem => ({
    ...message(''),
    body: { t: 'sticker', eventType: 'm.sticker', content },
  });
  const bird = { url: 'mxc://example.org/bird', body: 'A small bird' };
  const seen = {
    mxc: 'mxc://example.org/bird',
    shortcode: 'A small bird',
    senderId: '@other:example.org',
    markedAsSpoiler: false,
  };
  assert.deepEqual(stickerOf(sticker(bird)), seen);
  const spoiler = { ...bird, [MATRIX_SPOILER_PROPERTY_NAME]: true };
  assert.deepEqual(stickerOf(sticker(spoiler)), { ...seen, markedAsSpoiler: true });
  // Its file is encrypted, and a pack is not.
  assert.equal(stickerOf(sticker({ body: 'A small bird', file: { url: bird.url } })), undefined);
  assert.equal(stickerOf(sticker({ url: 'https://example.org/bird' })), undefined);
  assert.equal(stickerOf(message('')), undefined);
});

test('a message without formatted text yields none', () => {
  const plain = message('');
  plain.body = {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: ':cat:' },
  };
  assert.deepEqual(getMessageEmojis(plain), []);
});

test('a reply quotes a poll and the end of a poll, in either form', () => {
  const poll: EventItem = {
    ...message(''),
    body: {
      t: 'poll',
      eventType: 'm.poll.start',
      content: {
        'm.poll': {
          question: { 'm.text': [{ body: 'Lunch where?' }] },
          answers: [{ 'm.id': 'a', 'm.text': [{ body: 'Tacos' }] }],
        },
        'm.text': [{ body: 'Lunch where?' }],
      },
      poll: {
        question: 'Lunch where?',
        kind: 'disclosed',
        maxSelections: 1,
        answers: [{ id: 'a', text: 'Tacos' }],
        votes: [],
        voterCount: 0,
        ownAnswers: [],
        unreadable: 0,
        incomplete: false,
        editable: false,
        hasBeenEdited: false,
      },
    },
  };
  const quotedPoll = quotedEvent(poll);
  assert.ok(quotedPoll);
  assert.equal(getEventDisplayBody(quotedPoll.eventType, quotedPoll.content), 'Poll: Lunch where?');

  // An end with only the text the stable form requires.
  const end: EventItem = {
    ...message(''),
    body: {
      t: 'pollEnd',
      eventType: 'm.poll.end',
      content: {
        'm.relates_to': { rel_type: 'm.reference', event_id: '$poll' },
        'm.text': [{ body: 'The poll has ended. Tacos won.' }],
      },
      pollEventId: '$poll',
    },
  };
  const quotedEnd = quotedEvent(end);
  assert.ok(quotedEnd);
  assert.equal(
    getEventDisplayBody(quotedEnd.eventType, quotedEnd.content),
    'The poll has ended. Tacos won.'
  );
  assert.equal(previewOfItem(end).body, 'The poll has ended. Tacos won.');

  // Anything else is not quoted.
  assert.equal(quotedEvent({ ...message(''), body: { t: 'callInvite' } }), undefined);
});
