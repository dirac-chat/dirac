import test from 'node:test';
import assert from 'node:assert/strict';
import type { ReactionGroup } from '../../../backend/protocol.gen';
import type { SearchEvent } from './searchIndex';
import { anyFilter, filterCount, holdsTo, linkHosts, readFilters } from './filterValues';

const ME = '@river:example.org';
const message = (content: Record<string, unknown>, extra: Partial<SearchEvent> = {}): SearchEvent => ({
  event_id: '$one',
  room_id: '!deck:example.org',
  sender: '@harbor:example.org',
  origin_server_ts: 1_000,
  type: 'm.room.message',
  content,
  ...extra,
});
const thumbs: ReactionGroup[] = [
  { key: '👍', senders: [{ userId: '@harbor:example.org', ts: 2_000, pending: false }] },
];

test('the address reads back as filters', () => {
  const params = new URLSearchParams();
  params.set('senders', '@a:example.org,@b:example.org');
  params.set('has', 'image');
  params.set('mentionedRoom', 'true');
  params.set('afterTs', '1000');
  params.set('domains', 'Charts.Example.org');
  const filters = readFilters(params);
  assert.deepEqual(filters.senders, ['@a:example.org', '@b:example.org']);
  assert.deepEqual(filters.hasTypes, ['image']);
  assert.equal(filters.mentionedRoom, true);
  assert.equal(filters.mentionedUser, undefined);
  assert.equal(filters.afterTs, 1000);
  assert.deepEqual(filters.domains, ['charts.example.org']);
  assert.equal(filterCount(filters), 6);
  assert.equal(anyFilter(readFilters(new URLSearchParams('term=x'))), false);
});

test('links are found as the index finds them', () => {
  assert.deepEqual(linkHosts('see https://Charts.example.org/tide, and http://b.example.com.'), [
    'charts.example.org',
    'b.example.com',
  ]);
  assert.deepEqual(linkHosts('xhttps://not.example.org'), []);
});

test('a message holds to each filter the homeserver cannot apply', () => {
  const text = message({ msgtype: 'm.text', body: 'beacon plain' });
  const link = message({ msgtype: 'm.text', body: 'beacon https://charts.example.org/tide' });
  const picture = message({ msgtype: 'm.image', body: 'beacon picture', url: 'mxc://x/y' });
  const file = message({ msgtype: 'm.file', body: 'beacon log', filename: 'log.txt' });
  const toMe = message({ msgtype: 'm.text', body: 'beacon', 'm.mentions': { user_ids: [ME] } });
  const toAll = message({ msgtype: 'm.text', body: 'beacon @room', 'm.mentions': { room: true } });

  assert.equal(holdsTo(text, [], {}, ME), true);
  assert.equal(holdsTo(picture, [], { hasTypes: ['image'] }, ME), true);
  assert.equal(holdsTo(text, [], { hasTypes: ['image'] }, ME), false);
  assert.equal(holdsTo(file, [], { hasTypes: ['file'] }, ME), true);
  assert.equal(holdsTo(link, [], { hasTypes: ['url'] }, ME), true);
  assert.equal(holdsTo(text, [], { hasTypes: ['url', 'image'] }, ME), false);
  assert.equal(holdsTo(link, [], { domains: ['charts.example.org'] }, ME), true);
  assert.equal(holdsTo(link, [], { domains: ['other.example.org'] }, ME), false);
  assert.equal(holdsTo(toMe, [], { mentionedUser: true }, ME), true);
  assert.equal(holdsTo(text, [], { mentionedUser: true }, ME), false);
  assert.equal(holdsTo(toMe, [], { mentionedUserIds: [ME] }, ME), true);
  assert.equal(holdsTo(toAll, [], { mentionedRoom: true }, ME), true);
  assert.equal(holdsTo(toMe, [], { mentionedRoom: true }, ME), false);
  assert.equal(holdsTo(text, [], { senders: ['@harbor:example.org'] }, ME), true);
  assert.equal(holdsTo(text, [], { senders: [ME] }, ME), false);
  assert.equal(holdsTo(text, [], { afterTs: 1_000, beforeTs: 1_000 }, ME), true);
  assert.equal(holdsTo(text, [], { afterTs: 1_001 }, ME), false);
  assert.equal(holdsTo(text, [], { beforeTs: 999 }, ME), false);
  // Stickers and polls are never messages the homeserver's search finds.
  assert.equal(holdsTo(text, [], { hasTypes: ['sticker', 'poll'] }, ME), false);
});

test('reactions hold by key, by who gave them, or both', () => {
  const text = message({ msgtype: 'm.text', body: 'beacon' });
  const byKey = { predicates: [{ reactions: [{ canonicalKey: 'u:👍' }] }] };
  const bySender = { predicates: [{ sender: '@harbor:example.org' }] };
  const other = { predicates: [{ reactions: [{ canonicalKey: 'u:🔥' }] }] };
  assert.equal(holdsTo(text, thumbs, { reactions: byKey }, ME), true);
  assert.equal(holdsTo(text, thumbs, { reactions: bySender }, ME), true);
  assert.equal(holdsTo(text, thumbs, { reactions: other }, ME), false);
  // Not known: not shown as if it held.
  assert.equal(holdsTo(text, undefined, { reactions: byKey }, ME), false);
});
