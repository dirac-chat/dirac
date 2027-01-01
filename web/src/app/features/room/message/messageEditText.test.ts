import assert from 'node:assert/strict';
import test from 'node:test';
import { Descendant, Node } from 'slate';
import {
  editedTextOf,
  getMessageEdit,
  getMessageEditInitialValue,
  newestEditable,
} from './messageEdit';
import { BlockType } from '../../../components/editor/types';
import { EventItem, JsonValue, TimelineItem } from '../../../../backend/protocol.gen';

const me = '@me:test';

type Content = Record<string, unknown>;

const message = (content: Content, more: Partial<EventItem> = {}): EventItem => ({
  id: 'item',
  eventId: '$original',
  sender: me,
  ts: 1,
  isOwn: true,
  editable: true,
  senderNameAmbiguous: false,
  edited: false,
  previousContents: [],
  canReply: true,
  highlighted: false,
  body: { t: 'message', eventType: 'm.room.message', content: content as JsonValue },
  reactions: [],
  receipts: [],
  ...more,
});

const line = (...children: object[]) =>
  [{ type: BlockType.Paragraph, children }] as unknown as Descendant[];
const words = (document: Descendant[]) => document.map((node) => Node.string(node)).join('\n');
const edit = (content: Content, children: Descendant[], isMarkdown = false) =>
  getMessageEdit(me, message(content), { children }, isMarkdown)?.content;

const PICTURE = {
  msgtype: 'm.image',
  body: 'harbor.png',
  filename: 'harbor.png',
  url: 'mxc://test/harbor',
  info: { w: 4, h: 3, mimetype: 'image/png' },
};
const HTML = 'org.matrix.custom.html';

test('an edit starts from the words of a message, and from the caption of an attachment', () => {
  const starts = (content: Content, isMarkdown = false) =>
    words(getMessageEditInitialValue(message(content), isMarkdown));
  assert.equal(starts({ msgtype: 'm.text', body: 'See you\nat noon' }), 'See you\nat noon');
  assert.equal(starts(PICTURE), '', 'the name of a file is no caption');
  assert.equal(starts({ ...PICTURE, filename: undefined }), '', 'nor where there is only a name');
  assert.equal(starts({ ...PICTURE, body: 'The harbor' }), 'The harbor');
  const bold = {
    msgtype: 'm.text',
    body: 'High **tide**',
    format: HTML,
    formatted_body: 'High <strong>tide</strong>',
  };
  const tide = getMessageEditInitialValue(message(bold), false);
  assert.deepEqual(tide, line({ text: 'High ' }, { text: 'tide', bold: true }), 'as it looks');
  assert.equal(starts({ msgtype: 'm.text', body: 7 }), '');
});

test('what is sent has a formatted body only where the words alone do not say it', () => {
  const plain = { msgtype: 'm.notice', body: 'Before' };
  assert.deepEqual(edit(plain, line({ text: '  After ' })), {
    msgtype: 'm.notice',
    body: 'After',
    'm.mentions': {},
  });
  assert.deepEqual(edit(plain, line({ text: 'High ' }, { text: 'tide', bold: true })), {
    msgtype: 'm.notice',
    body: 'High tide',
    format: HTML,
    formatted_body: 'High <strong>tide</strong>',
    'm.mentions': {},
  });
  assert.equal(
    edit(plain, line({ text: 'High **tide**' }), true)?.formatted_body,
    'High <strong data-md="**">tide</strong>'
  );
  assert.equal(edit(plain, line({ text: 'High **tide**' }))?.body, 'High **tide**');
});

test('of an attachment only the caption changes', () => {
  const captioned = {
    ...PICTURE,
    body: 'The **harbor**',
    format: HTML,
    formatted_body: 'The <strong>harbor</strong>',
    'm.relates_to': { 'm.in_reply_to': { event_id: '$asked' } },
    'm.new_content': { body: 'older' },
    'page.codeberg.everypizza.msc4193.spoiler': true,
  };
  const file = {
    msgtype: 'm.image',
    filename: 'harbor.png',
    url: PICTURE.url,
    info: PICTURE.info,
    'page.codeberg.everypizza.msc4193.spoiler': true,
    'm.mentions': {},
  };
  assert.deepEqual(edit(captioned, line({ text: 'The pier' })), { ...file, body: 'The pier' });
  assert.deepEqual(edit(captioned, line({ text: 'The pier', bold: true })), {
    ...file,
    body: 'The pier',
    format: HTML,
    formatted_body: '<strong>The pier</strong>',
  });
  assert.deepEqual(edit(captioned, line({ text: ' ' })), { ...file, body: 'harbor.png' });
  assert.equal(edit(PICTURE, line({ text: 'The harbor' }))?.body, 'The harbor');
});

test('an emptied message sends nothing, and neither does an attachment without a caption', () => {
  assert.equal(edit({ msgtype: 'm.text', body: 'Hello' }, line({ text: '  ' })), undefined);
  assert.equal(edit(PICTURE, line({ text: '' })), undefined);
});

test('the same words with other formatting are an edit', () => {
  const plain = { msgtype: 'm.text', body: 'tide' };
  const bold = { ...plain, format: HTML, formatted_body: '<strong>tide</strong>' };
  assert.ok(edit(plain, line({ text: 'tide', bold: true })));
  assert.ok(edit(bold, line({ text: 'tide' })));
  assert.equal(edit(bold, line({ text: 'tide', bold: true })), undefined);
});

test('whether a message was changed since is told by its words and their formatting', () => {
  const text = (content: Content) => editedTextOf(message(content));
  const plain = { msgtype: 'm.text', body: 'tide' };
  assert.equal(text(plain), text({ ...plain, 'm.mentions': { room: true } }));
  assert.notEqual(text(plain), text({ ...plain, body: 'tides' }));
  assert.notEqual(text(plain), text({ ...plain, formatted_body: '<em>tide</em>' }));
  assert.equal(text(PICTURE), text({ ...PICTURE, url: 'mxc://test/other' }));
  assert.notEqual(text(PICTURE), text({ ...PICTURE, body: 'The harbor' }));
});

test('the newest message that can be edited is found past those that cannot', () => {
  const entry = (id: string, more: Partial<EventItem> = {}): TimelineItem =>
    ({
      kind: 'event',
      ...message({ msgtype: 'm.text', body: id }, { id, ...more }),
    } as TimelineItem);
  const items = [
    entry('older'),
    entry('mine'),
    entry('theirs', { isOwn: false }),
    entry('locked', { editable: false }),
  ];
  assert.equal(newestEditable(items)?.id, 'mine');
  assert.equal(newestEditable(items.slice(2)), undefined);
  assert.equal(newestEditable([...items, entry('unsent', { eventId: undefined })])?.id, 'unsent');
});
