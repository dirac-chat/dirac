import assert from 'node:assert/strict';
import test from 'node:test';
import { Descendant, createEditor } from 'slate';
import {
  EditAborted,
  MessageEdit,
  canEditMessage,
  getMessageEdit,
  getMessageEditInitialValue,
  replySenderOf,
  saveMessageEdit,
} from './messageEdit';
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
  senderNameAmbiguous: false,
  edited: false,
  previousContents: [],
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

test('an edit that was only opened sends nothing, whatever app wrote the message', () => {
  const written: [string, string][] = [
    ['* a b', '* a <b>b</b>'],
    ['``` a b', '``` a <strong>b</strong>'],
    ['one two', '<p>one</p>\n<p><em>two</em></p>'],
    ['- one', '<ul>\n<li>one</li>\n</ul>\n'],
    ['code', '<pre><code>\ncode\n\n</code></pre>'],
  ];
  written.forEach(([body, html]) => {
    const item = message({
      msgtype: 'm.text',
      body,
      format: 'org.matrix.custom.html',
      formatted_body: html,
    });
    [true, false].forEach((isMarkdown) => {
      const children = getMessageEditInitialValue(item, isMarkdown);
      assert.equal(getMessageEdit(sender, item, { children }, isMarkdown), undefined, html);
      const more = [...children, { type: BlockType.Paragraph, children: [{ text: 'more' }] }];
      assert.ok(getMessageEdit(sender, item, { children: more as Descendant[] }, isMarkdown));
    });
  });
});

test('a link that only looks like "@room" does not notify everybody when its message is edited', () => {
  const mentionsOf = (words: string) => {
    const link = `<a href="https://matrix.to/#/!room:test">${words}</a>`;
    const item = message({
      msgtype: 'm.text',
      body: 'hall',
      format: 'org.matrix.custom.html',
      formatted_body: `${link} is there`,
    });
    const children = getMessageEditInitialValue(item, true);
    children.push({ type: BlockType.Paragraph, children: [{ text: 'more' }] });
    const result = getMessageEdit(sender, item, { children }, true);
    assert.ok(result);
    assert.ok(String(result.content.formatted_body).startsWith(link));
    return [result.mentions, result.content['m.mentions']];
  };
  assert.deepEqual(mentionsOf('@room '), [{}, {}]);
  assert.deepEqual(mentionsOf(' @room'), [{}, {}]);
  assert.deepEqual(mentionsOf('@room'), [{ room: true }, { room: true }]);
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

/** A reply to a message that is not loaded, and the text of its edit. */
const farReply = () => {
  const item = message(
    { msgtype: 'm.text', body: 'Hello', 'm.mentions': { user_ids: [alice] } },
    { eventId: '$far-back', event: { t: 'unavailable' } }
  );
  const children = [{ type: BlockType.Paragraph, children: [{ text: 'Hello there' }] }];
  return { item, children: children as ReturnType<typeof getMessageEditInitialValue> };
};

/** A backend whose `event.raw` answers only when `answer()` is called. */
const slowLookup = () => {
  let answer: () => void = () => undefined;
  const asked = new Promise<void>((resolveAsked) => {
    answer = resolveAsked;
  });
  const sent: MessageEdit[] = [];
  const handedOver: number[] = [];
  return {
    answer: () => answer(),
    sent,
    handedOver,
    fetchEvent: async () => {
      await asked;
      return { sender: alice };
    },
    sendEdit: async (made: MessageEdit) => {
      sent.push(made);
    },
    onHandOver: () => handedOver.push(sent.length),
  };
};

test('a save aborted while the reply is looked up sends nothing', async () => {
  const { item, children } = farReply();
  const backend = slowLookup();
  const controller = new AbortController();
  const saving = saveMessageEdit({
    ownUserId: sender,
    item,
    children,
    isMarkdown: false,
    signal: controller.signal,
    ...backend,
  });
  // Cancel, Escape or leaving the edit, while `event.raw` is out.
  controller.abort();
  backend.answer();
  await assert.rejects(saving, EditAborted);
  assert.deepEqual(backend.sent, []);
  assert.deepEqual(backend.handedOver, []);
});

test('a save sends what the editor held when Save was pressed, with the implicit mention', async () => {
  const { item, children } = farReply();
  const backend = slowLookup();
  const editor = createEditor();
  editor.children = children;
  const saving = saveMessageEdit({
    ownUserId: sender,
    item,
    children: editor.children,
    isMarkdown: false,
    signal: new AbortController().signal,
    ...backend,
  });
  // Leaving the edit puts another draft into the same editor meanwhile.
  editor.children = [{ type: BlockType.Paragraph, children: [{ text: 'a draft for later' }] }];
  backend.answer();
  assert.equal(await saving, true);
  assert.equal(backend.sent.length, 1);
  assert.equal(backend.sent[0].content.body, 'Hello there');
  assert.deepEqual(backend.sent[0].content['m.mentions'], { user_ids: [alice] });
  assert.deepEqual(backend.handedOver, [0]);
});

test('a failed sender lookup leaves an edit unsent so it can be retried', async () => {
  const { item, children } = farReply();
  const backend = slowLookup();
  const options = {
    ownUserId: sender,
    item,
    children,
    isMarkdown: false,
    signal: new AbortController().signal,
    ...backend,
  };
  await assert.rejects(
    saveMessageEdit({
      ...options,
      fetchEvent: async () => {
        throw new Error('not found');
      },
    }),
    /not found/
  );
  assert.equal(backend.sent.length, 0);
  assert.deepEqual(backend.handedOver, []);
  backend.answer();
  assert.equal(await saveMessageEdit(options), true);
  assert.deepEqual(backend.sent[0].content['m.mentions'], { user_ids: [alice] });
});

test('a reply with no previous user mention can be edited without a lookup', async () => {
  const { children } = farReply();
  const item = message(
    { msgtype: 'm.text', body: 'Hello' },
    { eventId: '$gone', event: { t: 'unavailable' } }
  );
  const backend = slowLookup();
  assert.equal(
    await saveMessageEdit({
      ownUserId: sender,
      item,
      children,
      isMarkdown: false,
      signal: new AbortController().signal,
      ...backend,
      fetchEvent: async () => assert.fail('sender looked up'),
    }),
    true
  );
  assert.deepEqual(backend.sent[0].content['m.mentions'], {});
});

test('an edit that changes nothing ends at once, without a lookup', async () => {
  const { item } = farReply();
  let asked = false;
  const saved = await saveMessageEdit({
    ownUserId: sender,
    item,
    children: getMessageEditInitialValue(item, false),
    isMarkdown: false,
    signal: new AbortController().signal,
    fetchEvent: async () => {
      asked = true;
      return {};
    },
    onHandOver: () => assert.fail('handed over'),
    sendEdit: async () => assert.fail('sent'),
  });
  assert.equal(saved, false);
  assert.equal(asked, false);
});

test('a message still on its way can be edited, an attachment on its way cannot', () => {
  const sent = message({ msgtype: 'm.text', body: 'sent' });
  const echo: EventItem = { ...sent, eventId: undefined, sendState: { t: 'pending', since: 1 } };
  const failed: EventItem = {
    ...echo,
    sendState: { t: 'failed', reason: { t: 'other' }, error: 'refused' },
  };
  const picture = message({
    msgtype: 'm.image',
    body: 'cat.png',
    url: 'mxc://send-queue.localhost/x',
  });
  assert.equal(canEditMessage(sent), true);
  assert.equal(canEditMessage(echo), true);
  assert.equal(canEditMessage(failed), true);
  assert.equal(canEditMessage(picture), true);
  assert.equal(
    canEditMessage({ ...picture, eventId: undefined, sendState: { t: 'pending', since: 1 } }),
    false
  );
  assert.equal(canEditMessage({ ...sent, isOwn: false }), false);
  assert.equal(canEditMessage({ ...sent, editable: false }), false);
  assert.equal(canEditMessage({ ...sent, body: { t: 'redacted' } } as EventItem), false);
});

test('a message with unusual mentions is edited like any other', () => {
  [
    null,
    'all',
    7,
    [],
    { user_ids: 'all' },
    { user_ids: { includes: 1 } },
    { user_ids: [5, bob] },
  ].forEach((mentions) => {
    const original = message({ msgtype: 'm.text', body: 'Hello', 'm.mentions': mentions });
    assert.deepEqual(edit(original, [alice]).mentions, { user_ids: [alice] });
  });
});
