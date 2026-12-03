import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditor } from 'slate';
import { getMessageEdit, getMessageEditInitialValue, replySenderOf } from './messageEdit';
import { createMentionElement } from '../../../components/editor/utils';
import { BlockType } from '../../../components/editor/types';
import { EventItem, InReplyTo, JsonValue } from '../../../../backend/protocol.gen';

const alice = '@alice:test';
const bob = '@bob:test';
const sender = '@sender:test';
const roomId = '!room:test';

type Content = Record<string, unknown>;

const message = (content: Content, inReplyTo?: InReplyTo): EventItem => ({
  id: 'item',
  eventId: '$original',
  sender,
  ts: 1,
  isOwn: true,
  editable: true,
  edited: false,
  canReply: true,
  highlighted: false,
  body: { t: 'message', eventType: 'm.room.message', content: content as JsonValue },
  reactions: [],
  receipts: [],
  inReplyTo,
});

/** The item as the timeline shows it once an edit has been applied. */
const edited = (item: EventItem, content: Content): EventItem => ({
  ...item,
  edited: true,
  body: { t: 'message', eventType: 'm.room.message', content: content as JsonValue },
});

const edit = (original: EventItem, users: string[], text = 'Updated ', atRoom = false) => {
  const editor = createEditor();
  editor.children = [
    {
      type: BlockType.Paragraph,
      children: [
        { text },
        ...users.map((userId) => createMentionElement(userId, userId, false)),
        ...(atRoom ? [createMentionElement(roomId, '@room', false)] : []),
      ],
    },
  ];
  const result = getMessageEdit(sender, original, editor, false);
  assert.ok(result);
  return result;
};

['m.text', 'm.image'].forEach((msgtype) => {
  const original = () =>
    message({
      msgtype,
      body: 'Hello Alice',
      ...(msgtype === 'm.image' ? { filename: 'image.png', url: 'mxc://test/image' } : {}),
      'm.mentions': { user_ids: [alice] },
    });

  test(`${msgtype}: adding Bob only alerts Bob; the revised message mentions both users`, () => {
    const { content, mentions } = edit(original(), [alice, bob]);
    assert.deepEqual(mentions, { user_ids: [bob] });
    assert.deepEqual(content['m.mentions'], { user_ids: [alice, bob] });
    if (msgtype === 'm.image') {
      assert.equal(content.url, 'mxc://test/image');
      assert.equal(content.filename, 'image.png');
    }
  });

  test(`${msgtype}: removing a mention removes it from both fields`, () => {
    const { content, mentions } = edit(original(), []);
    assert.deepEqual(mentions, {});
    assert.deepEqual(content['m.mentions'], {});
  });

  test(`${msgtype}: successive edits compare with the latest revision`, () => {
    let item = original();
    const first = edit(item, [alice, bob]);
    item = edited(item, first.content);
    const second = edit(item, [alice, bob], 'Typo fixed ');
    assert.deepEqual(second.mentions, {});
    const removed = edit(item, [bob], 'Only Bob ');
    item = edited(item, removed.content);
    const readded = edit(item, [alice, bob], 'Alice again ');
    assert.deepEqual(readded.mentions, { user_ids: [alice] });
  });

  test(`${msgtype}: @room only alerts when newly added and can be removed`, () => {
    let item = original();
    const added = edit(item, [], 'Hello ', true);
    assert.deepEqual(added.mentions, { room: true });
    item = edited(item, added.content);
    const retained = edit(item, [], 'Hello again ', true);
    assert.deepEqual(retained.mentions, {});
    assert.deepEqual(retained.content['m.mentions'], { room: true });
    const removed = edit(item, []);
    assert.deepEqual(removed.content['m.mentions'], {});
  });

  test(`${msgtype}: editing a reply preserves its implicit mention without re-notifying`, () => {
    const replyTo: InReplyTo = {
      eventId: '$reply-target',
      event: {
        t: 'ready',
        event: {
          eventId: '$reply-target',
          sender: alice,
          ts: 1,
          body: { t: 'message', eventType: 'm.room.message', content: { body: 'Hi' } },
          local: false,
          failed: false,
        },
      },
    };
    const content: Content = {
      msgtype,
      body: 'Hello',
      ...(msgtype === 'm.image' ? { filename: 'image.png', url: 'mxc://test/image' } : {}),
      'm.mentions': { user_ids: [alice] },
    };
    const item = message(content, replyTo);
    const editor = createEditor();
    editor.children = getMessageEditInitialValue(item, false);
    editor.children.push({ type: BlockType.Paragraph, children: [{ text: 'Typo fixed' }] });
    const result = getMessageEdit(sender, item, editor, false);
    assert.ok(result);
    assert.deepEqual(result.mentions, {});
    assert.deepEqual(result.content['m.mentions'], { user_ids: [alice] });

    const silent = getMessageEdit(
      sender,
      message({ ...content, 'm.mentions': {} }, replyTo),
      editor,
      false
    );
    assert.ok(silent);
    assert.deepEqual(silent.content['m.mentions'], {});
    assert.deepEqual(silent.mentions, {});
  });
});

test('clearing an image caption removes user and room mentions while preserving the image', () => {
  const { content, mentions } = edit(
    message({
      msgtype: 'm.image',
      filename: 'image.png',
      body: 'Hello Alice @room',
      url: 'mxc://test/image',
      'm.mentions': { user_ids: [alice], room: true },
    }),
    [],
    ''
  );
  assert.deepEqual(mentions, {});
  assert.deepEqual(content['m.mentions'], {});
  assert.equal(content.body, 'image.png');
  assert.equal(content.url, 'mxc://test/image');
});

test('an unchanged message sends no edit', () => {
  const item = message({ msgtype: 'm.text', body: 'Hello' });
  const editor = createEditor();
  editor.children = getMessageEditInitialValue(item, false);
  assert.equal(getMessageEdit(sender, item, editor, false), undefined);
});

test('editing a reply whose target is not loaded asks who sent it, and keeps the mention', async () => {
  const replyTo: InReplyTo = { eventId: '$far-back', event: { t: 'unavailable' } };
  const item = message(
    { msgtype: 'm.notice', body: 'Hello', 'm.mentions': { user_ids: [alice] } },
    replyTo
  );
  const asked: string[] = [];
  const replySender = await replySenderOf(item, async (eventId) => {
    asked.push(eventId);
    return { event_id: eventId, sender: alice };
  });
  assert.deepEqual(asked, ['$far-back']);
  assert.equal(replySender, alice);

  const editor = createEditor();
  editor.children = getMessageEditInitialValue(item, false);
  editor.children.push({ type: BlockType.Paragraph, children: [{ text: 'Typo fixed' }] });
  const result = getMessageEdit(sender, item, editor, false, replySender);
  assert.ok(result);
  assert.deepEqual(result.content['m.mentions'], { user_ids: [alice] });
  assert.deepEqual(result.mentions, {});
});

test('a reply target that cannot be fetched leaves the sender unknown', async () => {
  const replyTo: InReplyTo = { eventId: '$gone', event: { t: 'loading' } };
  const item = message({ msgtype: 'm.text', body: 'Hello' }, replyTo);
  assert.equal(
    await replySenderOf(item, async () => {
      throw new Error('not found');
    }),
    undefined
  );
  assert.equal(
    await replySenderOf(message({ msgtype: 'm.text', body: 'Hi' }), async () => ({})),
    undefined
  );
});
