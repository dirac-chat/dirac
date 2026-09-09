import assert from 'node:assert/strict';
import test from 'node:test';
import { getNotificationTraits } from './matrix';
import { classifyNotificationEvent } from './classifier';
import { getDefaultNotificationSettings, shouldHighlightMessage } from './policy';
import { KeywordMatchMode } from './types';

const roomId = '!room:example.org';
const traitsFor = (body: string, keywordMatchMode?: KeywordMatchMode) =>
  getNotificationTraits({
    content: { body },
    myUserId: '@test:example.org',
    displayName: 'Test',
    username: 'test',
    keywords: ['release'],
    keywordMatchMode,
    isRegularMessage: true,
  });

test('testament neither triggers a name alert nor highlights; test does both', () => {
  const settings = getDefaultNotificationSettings();
  const unrelated = traitsFor('This testament is old.');
  assert.equal(unrelated.displayNameMention, false);
  assert.equal(unrelated.usernameMention, false);
  assert.equal(
    classifyNotificationEvent(settings, roomId, 'room', unrelated).desktopNotification,
    false
  );
  assert.equal(shouldHighlightMessage(settings, roomId, unrelated), false);
  const match = traitsFor('Hello, TEST!');
  assert.equal(match.displayNameMention, true);
  assert.equal(match.usernameMention, true);
  assert.equal(classifyNotificationEvent(settings, roomId, 'room', match).sound, true);
  assert.equal(shouldHighlightMessage(settings, roomId, match), true);
});

test('legacy exact user-link mentions stay explicit without matching their label or arbitrary attributes', () => {
  const settings = getDefaultNotificationSettings();
  settings.specials.display_name = 'disable';
  settings.specials.username = 'disable';
  const traits = (formattedBody: string, metadata?: object) =>
    getNotificationTraits({
      content: {
        body: 'Old Nickname',
        format: 'org.matrix.custom.html',
        formatted_body: formattedBody,
        ...(metadata ? { 'm.mentions': metadata } : {}),
      },
      myUserId: '@test:example.org',
      username: 'test',
      displayName: 'Test',
      keywords: [],
      isRegularMessage: true,
    });
  const link = '<a href="https://matrix.to/#/@test:example.org">Old Nickname</a>';
  assert.equal(classifyNotificationEvent(settings, roomId, 'room', traits(link)).sound, true);
  assert.equal(shouldHighlightMessage(settings, roomId, traits(link)), true);
  assert.equal(traits(link, {}).userMention, false);
  assert.equal(traits(`<mx-reply>${link}</mx-reply>Thanks`).userMention, false);
  assert.equal(traits('<span title="@test:example.org">Hi</span>').userMention, false);
  ['noscript', 'option', 'textarea', 'script', 'style', 'pre', 'code'].forEach((tag) => {
    const hidden = traits(`Hi<${tag}>${link}</${tag}>`);
    assert.equal(hidden.userMention, false);
    assert.equal(classifyNotificationEvent(settings, roomId, 'room', hidden).sound, false);
  });
  assert.equal(getNotificationTraits({
    content: { body: 'Hi', formatted_body: link }, myUserId: '@test:example.org',
    keywords: [], isRegularMessage: true,
  }).userMention, false);
});

test('keyword substring opt-in never enables substring matching for names or @room', () => {
  const match = traitsFor('testament prerelease @roommate', 'substring');
  assert.equal(match.keywordMatch, true);
  assert.equal(match.displayNameMention, false);
  assert.equal(match.usernameMention, false);
  assert.equal(match.atRoomMention, false);
  const defaults = traitsFor('testament prerelease @roommate');
  assert.equal(defaults.keywordMatch, false);
  assert.equal(shouldHighlightMessage(getDefaultNotificationSettings(), roomId, defaults), false);
});

test('keyword and direct mention alerts keep their independent levels and both highlight', () => {
  const settings = getDefaultNotificationSettings();
  const keyword = traitsFor('release');
  const mention = getNotificationTraits({
    content: { body: 'Hello', 'm.mentions': { user_ids: ['@test:example.org'] } },
    myUserId: '@test:example.org',
    keywords: ['release'],
    isRegularMessage: true,
  });
  assert.equal(
    classifyNotificationEvent(settings, roomId, 'room', keyword).effect,
    'notify_silent'
  );
  assert.equal(classifyNotificationEvent(settings, roomId, 'room', mention).effect, 'notify_loud');
  assert.equal(shouldHighlightMessage(settings, roomId, keyword), true);
  assert.equal(shouldHighlightMessage(settings, roomId, mention), true);
  settings.specials.keyword = 'disable';
  assert.equal(shouldHighlightMessage(settings, roomId, keyword), false);
  assert.equal(classifyNotificationEvent(settings, roomId, 'room', mention).sound, true);
  // Disabling direct-mention alerts preserves their existing visual emphasis.
  settings.specials.user_mention = 'disable';
  assert.equal(classifyNotificationEvent(settings, roomId, 'room', mention).sound, false);
  assert.equal(shouldHighlightMessage(settings, roomId, mention), true);
});

test('every enabled special alert level highlights, including room overrides', () => {
  const settings = getDefaultNotificationSettings();
  const keyword = traitsFor('release');
  (['notify_loud', 'notify_silent', 'show_ping'] as const).forEach((level) => {
    settings.specials.keyword = level;
    assert.equal(shouldHighlightMessage(settings, roomId, keyword), true);
  });
  settings.specials.keyword = 'disable';
  settings.roomOverrides[roomId] = { specialMessages: 'notify_silent' };
  assert.equal(shouldHighlightMessage(settings, roomId, keyword), true);
  settings.roomOverrides[roomId] = { specialMessages: 'disable' };
  assert.equal(shouldHighlightMessage(settings, roomId, keyword), false);
});

test('reply fallbacks and HTML attributes cannot create unexplained name or keyword highlights', () => {
  const settings = getDefaultNotificationSettings();
  const traits = getNotificationTraits({
    content: {
      format: 'org.matrix.custom.html',
      body: '> <@test:example.org> release\n\nThanks',
      formatted_body:
        '<mx-reply>Test release</mx-reply><a href="https://test.example/release">Thanks</a>',
    },
    myUserId: '@test:example.org',
    displayName: 'Test',
    username: 'test',
    keywords: ['release'],
    isRegularMessage: true,
  });
  assert.equal(shouldHighlightMessage(settings, roomId, traits), false);
  assert.equal(
    classifyNotificationEvent(settings, roomId, 'room', traits).desktopNotification,
    false
  );
});

test('room-wide matches highlight unless suppressed; ordinary message alerts do not', () => {
  const settings = getDefaultNotificationSettings();
  const atRoom = traitsFor('Hello @room');
  assert.equal(shouldHighlightMessage(settings, roomId, atRoom), true);
  settings.roomOverrides[roomId] = { suppressAtRoom: true };
  assert.equal(shouldHighlightMessage(settings, roomId, atRoom), false);
  const ordinary = traitsFor('Hello');
  assert.equal(classifyNotificationEvent(settings, roomId, 'dm', ordinary).sound, true);
  assert.equal(shouldHighlightMessage(settings, roomId, ordinary), false);
});
