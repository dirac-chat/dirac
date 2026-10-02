import assert from 'node:assert/strict';
import test from 'node:test';
import { BackendNotificationContext, classifyBackendNotification } from './backend';
import { DEFAULT_NOTIFICATION_SETTINGS } from './settings';
import { NotificationSettings } from './types';

const ME = '@ada:example.org';
const ROOM = '!workshop:example.org';

const context = (overrides: Partial<BackendNotificationContext> = {}) => ({
  myUserId: ME,
  displayName: 'Ada',
  settings: DEFAULT_NOTIFICATION_SETTINGS,
  target: 'room' as const,
  ...overrides,
});

const message = (content: Record<string, unknown>, fields = {}) => ({
  roomId: ROOM,
  sender: '@bea:example.org',
  type: 'm.room.message',
  content: { msgtype: 'm.text', ...content },
  ...fields,
});

const settingsWith = (changes: Partial<NotificationSettings>): NotificationSettings => ({
  ...DEFAULT_NOTIFICATION_SETTINGS,
  ...changes,
});

test('what the account wrote itself is never announced', () => {
  assert.equal(
    classifyBackendNotification(message({ body: 'hi' }, { sender: ME }), context()),
    undefined
  );
});

test('only what a person wrote can be announced', () => {
  const reaction = {
    roomId: ROOM,
    sender: '@bea:example.org',
    type: 'm.reaction',
    content: { 'm.relates_to': { rel_type: 'm.annotation', event_id: '$one', key: '👍' } },
  };
  assert.equal(classifyBackendNotification(reaction, context()), undefined);
  // An event this device could not decrypt says nothing to go by.
  const sealed = { ...message({}), type: 'm.room.encrypted' };
  assert.equal(classifyBackendNotification(sealed, context()), undefined);
  assert.equal(
    classifyBackendNotification({ ...message({}), content: null }, context()),
    undefined
  );
});

test('a reply in a thread is not announced for the room', () => {
  const reply = message({
    body: 'in the thread',
    'm.relates_to': { rel_type: 'm.thread', event_id: '$root', is_falling_back: true },
  });
  assert.equal(classifyBackendNotification(reply, context()), undefined);
});

test('a message follows the level of the kind of room it is in', () => {
  const settings = settingsWith({
    defaults: {
      ...DEFAULT_NOTIFICATION_SETTINGS.defaults,
      room: 'show_unread',
      dm: 'notify_loud',
    },
  });
  const inRoom = classifyBackendNotification(message({ body: 'hi' }), context({ settings }));
  assert.equal(inRoom?.desktopNotification, false);
  assert.equal(inRoom?.sound, false);

  const inChat = classifyBackendNotification(
    message({ body: 'hi' }),
    context({ settings, target: 'dm' })
  );
  assert.equal(inChat?.desktopNotification, true);
  assert.equal(inChat?.sound, true);
});

test('a muted room announces nothing, not even a mention', () => {
  const settings = settingsWith({ roomOverrides: { [ROOM]: { muted: true } } });
  const mention = message({ body: 'Ada?', 'm.mentions': { user_ids: [ME] } });
  const outcome = classifyBackendNotification(mention, context({ settings }));
  assert.equal(outcome?.desktopNotification, false);
  assert.equal(outcome?.sound, false);
});

test('a mention is special, in a room that is otherwise quiet too', () => {
  const settings = settingsWith({
    defaults: { ...DEFAULT_NOTIFICATION_SETTINGS.defaults, room: 'ignore' },
    specials: { ...DEFAULT_NOTIFICATION_SETTINGS.specials, user_mention: 'notify_loud' },
  });
  const mention = message({ body: 'look at this', 'm.mentions': { user_ids: [ME] } });
  const outcome = classifyBackendNotification(mention, context({ settings }));
  assert.equal(outcome?.isSpecial, true);
  assert.deepEqual(outcome?.specialKinds, ['user_mention']);
  assert.equal(outcome?.desktopNotification, true);
  assert.equal(outcome?.sound, true);
});

test('a keyword of the user makes a message special', () => {
  const settings = settingsWith({
    keywords: ['lighthouse'],
    specials: { ...DEFAULT_NOTIFICATION_SETTINGS.specials, keyword: 'notify_loud' },
  });
  const outcome = classifyBackendNotification(
    message({ body: 'meet at the lighthouse' }),
    context({ settings })
  );
  assert.deepEqual(outcome?.specialKinds, ['keyword']);
  assert.equal(outcome?.sound, true);
});

test('an edit is announced only for whom it newly names', () => {
  const edit = (mentions: string[]) =>
    message({
      body: '* fixed',
      'm.new_content': { msgtype: 'm.text', body: 'fixed' },
      'm.relates_to': { rel_type: 'm.replace', event_id: '$original' },
      'm.mentions': { user_ids: mentions },
    });
  const plain = classifyBackendNotification(edit([]), context());
  assert.equal(plain?.desktopNotification, false);
  assert.equal(plain?.sound, false);

  const naming = classifyBackendNotification(edit([ME]), context());
  assert.deepEqual(naming?.specialKinds, ['user_mention']);
});
