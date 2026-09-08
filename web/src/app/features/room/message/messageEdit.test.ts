import assert from 'node:assert/strict';
import test from 'node:test';
import { createEditor } from 'slate';
import { IContent, MatrixClient, MatrixEvent, MsgType, Room } from 'matrix-js-sdk';
import { getMessageEditContent, getMessageEditInitialValue } from './messageEdit';
import { createMentionElement } from '../../../components/editor/utils';
import { BlockType } from '../../../components/editor/types';
import { classifyNotificationEvent } from '../../../notifications/classifier';
import {
  getNotificationTraits,
  isNotificationEdit,
  shouldTrackNotificationEvent,
} from '../../../notifications/matrix';
import { getDefaultNotificationSettings } from '../../../notifications/policy';

const alice = '@alice:test';
const bob = '@bob:test';
const sender = '@sender:test';
const roomId = '!room:test';
const mx = { getUserId: () => sender } as MatrixClient;
const room = { getTimelineForEvent: () => undefined } as unknown as Room;

const message = (content: IContent, eventId = '$original') =>
  new MatrixEvent({ event_id: eventId, type: 'm.room.message', sender, room_id: roomId, content });

const edit = (original: MatrixEvent, users: string[], text = 'Updated ', atRoom = false) => {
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
  const content = getMessageEditContent(mx, room, roomId, original, editor, false);
  assert.ok(content);
  return content;
};

const outcome = (content: IContent, userId: string) => {
  const event = message(content, '$edit');
  assert.equal(shouldTrackNotificationEvent(event, userId), true);
  return classifyNotificationEvent(
    getDefaultNotificationSettings(),
    roomId,
    'dm',
    getNotificationTraits({
      content,
      myUserId: userId,
      displayName: userId,
      username: userId,
      keywords: ['Updated'],
      isRegularMessage: true,
      isEdit: isNotificationEdit(event),
    })
  );
};

[MsgType.Text, MsgType.Image].forEach((msgtype) => {
  const original = () =>
    message({
      msgtype,
      body: 'Hello Alice',
      ...(msgtype === MsgType.Image ? { filename: 'image.png', url: 'mxc://test/image' } : {}),
      'm.mentions': { user_ids: [alice] },
    });

  test(`${msgtype}: adding Bob only alerts Bob; the revised message mentions both users`, () => {
    const content = edit(original(), [alice, bob]);
    assert.deepEqual(content['m.mentions'], { user_ids: [bob] });
    assert.deepEqual(content['m.new_content']['m.mentions'], { user_ids: [alice, bob] });
    assert.equal(outcome(content, bob).sound, true);
    assert.equal(outcome(content, bob).desktopNotification, true);
    assert.equal(outcome(content, alice).effect, 'none');
    if (msgtype === MsgType.Image) {
      assert.equal(content['m.new_content'].url, 'mxc://test/image');
      assert.equal(content['m.new_content'].filename, 'image.png');
    }
  });

  test(`${msgtype}: removing a mention removes it from both fields and stays silent`, () => {
    const content = edit(original(), []);
    assert.deepEqual(content['m.mentions'], {});
    assert.deepEqual(content['m.new_content']['m.mentions'], {});
    assert.equal(outcome(content, alice).effect, 'none');
  });

  test(`${msgtype}: successive edits compare with the latest revision`, () => {
    const event = original();
    const first = edit(event, [alice, bob]);
    event.makeReplaced(message(first, '$first'));
    const second = edit(event, [alice, bob], 'Typo fixed ');
    assert.deepEqual(second['m.mentions'], {});
    assert.equal(outcome(second, bob).effect, 'none');
    const removed = edit(event, [bob], 'Only Bob ');
    event.makeReplaced(message(removed, '$removed'));
    const readded = edit(event, [alice, bob], 'Alice again ');
    assert.deepEqual(readded['m.mentions'], { user_ids: [alice] });
  });

  test(`${msgtype}: @room only alerts when newly added and can be removed`, () => {
    const event = original();
    const added = edit(event, [], 'Hello ', true);
    assert.deepEqual(added['m.mentions'], { room: true });
    assert.equal(outcome(added, bob).desktopNotification, true);
    event.makeReplaced(message(added, '$room'));
    const retained = edit(event, [], 'Hello again ', true);
    assert.deepEqual(retained['m.mentions'], {});
    assert.deepEqual(retained['m.new_content']['m.mentions'], { room: true });
    assert.equal(outcome(retained, bob).effect, 'none');
    const removed = edit(event, []);
    assert.deepEqual(removed['m.new_content']['m.mentions'], {});
  });

  test(`${msgtype}: editing a reply preserves its implicit mention without re-notifying`, () => {
    const event = original();
    event.getWireContent().body = 'Hello';
    event.getWireContent()['m.relates_to'] = { 'm.in_reply_to': { event_id: '$reply-target' } };
    const replyRoom = {
      getTimelineForEvent: () => undefined,
      findEventById: () => new MatrixEvent({ sender: alice }),
    } as unknown as Room;
    const editor = createEditor();
    editor.children = getMessageEditInitialValue(replyRoom, event, false);
    editor.children.push({ type: BlockType.Paragraph, children: [{ text: 'Typo fixed' }] });
    const content = getMessageEditContent(mx, replyRoom, roomId, event, editor, false);
    assert.ok(content);
    assert.deepEqual(content['m.mentions'], {});
    assert.deepEqual(content['m.new_content']['m.mentions'], { user_ids: [alice] });
    assert.equal(outcome(content, alice).effect, 'none');

    event.getWireContent()['m.mentions'] = {};
    const silentReply = getMessageEditContent(mx, replyRoom, roomId, event, editor, false);
    assert.ok(silentReply);
    assert.deepEqual(silentReply['m.new_content']['m.mentions'], {});
    assert.deepEqual(silentReply['m.mentions'], {});
  });
});

test('clearing an image caption removes user and room mentions while preserving the image', () => {
  const content = edit(
    message({
      msgtype: MsgType.Image,
      filename: 'image.png',
      body: 'Hello Alice @room',
      url: 'mxc://test/image',
      'm.mentions': { user_ids: [alice], room: true },
    }),
    [],
    ''
  );
  assert.deepEqual(content['m.mentions'], {});
  assert.deepEqual(content['m.new_content']['m.mentions'], {});
  assert.equal(content['m.new_content'].body, 'image.png');
  assert.equal(content['m.new_content'].url, 'mxc://test/image');
  assert.equal(outcome(content, alice).effect, 'none');
});
