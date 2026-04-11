import test from 'node:test';
import assert from 'node:assert/strict';
import { buildIndexableEvent, getEditContent, reindexStoredEventContent } from './eventIndexUtils';
import { storedMessageToEventWithRoomId } from './storedEventMapper';
import type { StoredMessage } from './types';

test('extracts message metadata, mentions, urls, media, reply, and thread fields', () => {
  const result = buildIndexableEvent({
    eventId: '$event',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 10,
    type: 'm.room.message',
    myUserId: '@me:example.org',
    content: {
      msgtype: 'm.image',
      body: 'See https://example.org/path @me:example.org',
      formatted_body: '<a href="https://example.org/path">link</a>',
      filename: 'photo.png',
      url: 'mxc://example.org/media',
      info: {
        mimetype: 'image/png',
        size: 1234,
        w: 320,
        h: 240,
        thumbnail_url: 'mxc://example.org/thumb',
      },
      'm.mentions': {
        room: true,
        user_ids: ['@me:example.org', '@bob:example.org'],
      },
      'm.relates_to': {
        rel_type: 'm.thread',
        event_id: '$thread',
        'm.in_reply_to': {
          event_id: '$reply',
        },
      },
    },
  });

  assert.ok(result);
  assert.equal(result.contentKind, 'message');
  assert.equal(result.msgtype, 'm.image');
  assert.equal(result.mentionsRoom, true);
  assert.equal(result.mentionsUser, true);
  assert.deepEqual(result.mentions.map((mention) => mention.userId), [
    '@me:example.org',
    '@bob:example.org',
  ]);
  assert.equal(result.threadRootId, '$thread');
  assert.equal(result.replyToEventId, '$reply');
  assert.equal(result.hasUrl, true);
  assert.equal(result.urls[0]?.domain, 'example.org');
  assert.equal(result.media?.mediaKind, 'image');
  assert.equal(result.media?.mxcUrl, 'mxc://example.org/media');
  assert.match(result.searchText ?? '', /photo\.png/);
});

test('extracts unstable poll content into searchable poll rows', () => {
  const result = buildIndexableEvent({
    eventId: '$poll',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 20,
    type: 'org.matrix.msc3381.poll.start',
    myUserId: '@me:example.org',
    content: {
      'org.matrix.msc3381.poll.start': {
        question: {
          'org.matrix.msc1767.text': 'Lunch?',
        },
        answers: [
          { id: 'a', 'org.matrix.msc1767.text': 'Pizza' },
          { id: 'b', 'org.matrix.msc1767.text': 'Sushi' },
        ],
        kind: 'org.matrix.msc3381.poll.disclosed',
        max_selections: 1,
      },
    },
  });

  assert.ok(result);
  assert.equal(result.contentKind, 'poll');
  assert.equal(result.hasPoll, true);
  assert.deepEqual(result.poll, {
    question: 'Lunch?',
    answers: ['Pizza', 'Sushi'],
    maxSelections: 1,
    pollKind: 'org.matrix.msc3381.poll.disclosed',
    isUndisclosed: false,
  });
  assert.match(result.searchText ?? '', /Lunch\?/);
  assert.match(result.searchText ?? '', /Pizza/);
});

test('extracts custom emoji reactions with canonical MXC identity and shortcode', () => {
  const result = buildIndexableEvent({
    eventId: '$reaction',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 30,
    type: 'm.reaction',
    myUserId: '@me:example.org',
    content: {
      'm.relates_to': {
        rel_type: 'm.annotation',
        event_id: '$target',
        key: 'mxc://example.org/blobcat',
      },
      shortcode: 'blobcat',
    },
  });

  assert.ok(result);
  assert.equal(result.contentKind, 'reaction');
  assert.deepEqual(result.reaction, {
    targetEventId: '$target',
    reactionKind: 'custom',
    reactionCanonicalKey: 'c:mxc://example.org/blobcat',
    reactionUnicode: undefined,
    reactionMxcUrl: 'mxc://example.org/blobcat',
    shortcode: 'blobcat',
  });
});

test('reindexStoredEventContent keeps reply/thread metadata while refreshing derived fields', () => {
  const result = reindexStoredEventContent(
    {
      eventId: '$event',
      roomId: '!room:example.org',
      sender: '@alice:example.org',
      originServerTs: 40,
      type: 'm.room.message',
      contentKind: 'message',
      effectiveContent: {
        msgtype: 'm.text',
        body: 'Old body',
      },
      mentionsRoom: false,
      mentionsUser: false,
      mentions: [],
      threadRootId: '$thread',
      replyToEventId: '$reply',
      relationType: 'm.thread',
      msgtype: 'm.text',
      hasUrl: false,
      hasMedia: false,
      hasAttachment: false,
      hasPoll: false,
      hasSticker: false,
      urls: [],
    },
    {
      body: 'New body https://example.com',
      formatted_body: '<a href="https://example.com">New body</a>',
    },
    '@me:example.org'
  );

  assert.ok(result);
  assert.equal(result.body, 'New body https://example.com');
  assert.equal(result.threadRootId, '$thread');
  assert.equal(result.replyToEventId, '$reply');
  assert.equal(result.hasUrl, true);
  assert.equal(result.urls[0]?.domain, 'example.com');
});

test('reindexStoredEventContent drops stale formatted fields removed by an edit', () => {
  const result = reindexStoredEventContent(
    {
      eventId: '$event',
      roomId: '!room:example.org',
      sender: '@alice:example.org',
      originServerTs: 45,
      type: 'm.room.message',
      contentKind: 'message',
      effectiveContent: {
        msgtype: 'm.text',
        body: 'Old body',
        formatted_body:
          '<a href="https://example.org/secret-search-term">Old body</a>',
      },
      mentionsRoom: false,
      mentionsUser: false,
      mentions: [],
      threadRootId: undefined,
      replyToEventId: undefined,
      relationType: undefined,
      msgtype: 'm.text',
      hasUrl: false,
      hasMedia: false,
      hasAttachment: false,
      hasPoll: false,
      hasSticker: false,
      urls: [],
    },
    {
      body: 'Now plain text',
    },
    '@me:example.org'
  );

  assert.ok(result);
  assert.equal(result.formattedBody, undefined);
  assert.match(result.searchText ?? '', /Now plain text/);
  assert.doesNotMatch(result.searchText ?? '', /secret-search-term/);
});

test('does not treat mention-only formatted links as message URLs', () => {
  const result = buildIndexableEvent({
    eventId: '$mention',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 60,
    type: 'm.room.message',
    myUserId: '@me:example.org',
    content: {
      msgtype: 'm.text',
      body: 'hi @me:example.org',
      formatted_body:
        '<a href="https://matrix.to/#/%40me%3Aexample.org">@me:example.org</a>',
      'm.mentions': {
        user_ids: ['@me:example.org'],
      },
    },
  });

  assert.ok(result);
  assert.equal(result.mentionsUser, true);
  assert.equal(result.hasUrl, false);
  assert.deepEqual(result.urls, []);
});

test('does not index hidden href text from formatted body for plain text messages', () => {
  const result = buildIndexableEvent({
    eventId: '$hidden-href',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 65,
    type: 'm.room.message',
    myUserId: '@me:example.org',
    content: {
      msgtype: 'm.text',
      body: 'Visible text only',
      formatted_body:
        '<a href="https://example.org/secret-search-term">Visible text only</a>',
    },
  });

  assert.ok(result);
  assert.match(result.searchText ?? '', /Visible text only/);
  assert.doesNotMatch(result.searchText ?? '', /secret-search-term/);
});

test('does not treat reply fallback links in formatted body as message URLs', () => {
  const result = buildIndexableEvent({
    eventId: '$replying',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 70,
    type: 'm.room.message',
    myUserId: '@me:example.org',
    content: {
      msgtype: 'm.text',
      body: '> <@bob:example.org> previous message\n\nReply text',
      formatted_body:
        '<mx-reply><blockquote><a href="https://matrix.to/#/!room%3Aexample.org/%24reply">In reply to</a> <a href="https://matrix.to/#/%40bob%3Aexample.org">@bob:example.org</a><br />previous message</blockquote></mx-reply>Reply text',
      'm.relates_to': {
        'm.in_reply_to': {
          event_id: '$reply',
        },
      },
    },
  });

  assert.ok(result);
  assert.equal(result.replyToEventId, '$reply');
  assert.equal(result.hasUrl, false);
  assert.deepEqual(result.urls, []);
  assert.match(result.searchText ?? '', /Reply text/);
  assert.doesNotMatch(result.searchText ?? '', /previous message/);
  assert.doesNotMatch(result.searchText ?? '', /In reply to/);
});

test('sanitizes non-cloneable content before indexing', () => {
  const content: Record<string, unknown> & { self?: unknown } = {
    msgtype: 'm.text',
    body: 'Plain text',
    nested: {
      fn: () => 'not cloneable',
      ok: 'value',
    },
  };
  content.self = content;

  const result = buildIndexableEvent({
    eventId: '$contaminated',
    roomId: '!room:example.org',
    sender: '@alice:example.org',
    originServerTs: 80,
    type: 'm.room.message',
    myUserId: '@me:example.org',
    content,
  });

  assert.ok(result);
  assert.deepEqual(result.effectiveContent, {
    msgtype: 'm.text',
    body: 'Plain text',
    nested: {
      ok: 'value',
    },
  });
});

test('sanitizes edit content before sending it to the index worker', () => {
  const result = getEditContent({
    getContent: () => ({
      'm.new_content': {
        body: 'Updated body',
        nested: {
          fn: () => 'not cloneable',
          ok: 'value',
        },
      },
    }),
  } as never);

  assert.deepEqual(result, {
    body: 'Updated body',
    nested: {
      ok: 'value',
    },
  });
});

test('storedMessageToEventWithRoomId reconstructs full content and relations from stored JSON', () => {
  const storedMessage: StoredMessage = {
    event_id: '$event',
    room_id: '!room:example.org',
    sender: '@alice:example.org',
    origin_server_ts: 50,
    type: 'm.sticker',
    msgtype: null,
    content_kind: 'sticker',
    body: 'Sticker name',
    formatted_body: null,
    effective_content_json: JSON.stringify({
      body: 'Sticker name',
      url: 'mxc://example.org/sticker',
      info: {
        w: 128,
        h: 128,
      },
    }),
    mentions_room: 0,
    mentions_user: 0,
    thread_root_id: '$thread',
    reply_to_event_id: '$reply',
    relation_type: 'm.thread',
    has_url: 0,
    has_media: 1,
    has_attachment: 1,
    has_poll: 0,
    has_sticker: 1,
  };

  const reconstructed = storedMessageToEventWithRoomId(storedMessage);

  assert.equal(reconstructed.type, 'm.sticker');
  assert.equal(reconstructed.content.url, 'mxc://example.org/sticker');
  assert.deepEqual(reconstructed.content['m.relates_to'], {
    rel_type: 'm.thread',
    event_id: '$thread',
    'm.in_reply_to': {
      event_id: '$reply',
    },
  });
});
