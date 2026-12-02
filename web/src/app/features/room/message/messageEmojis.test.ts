import test from 'node:test';
import assert from 'node:assert/strict';
import type { EventItem } from '../../../../backend/protocol.gen';
import { getMessageEmojis } from './messageEmojis';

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

test('a message without formatted text yields none', () => {
  const plain = message('');
  plain.body = {
    t: 'message',
    eventType: 'm.room.message',
    content: { msgtype: 'm.text', body: ':cat:' },
  };
  assert.deepEqual(getMessageEmojis(plain), []);
});
