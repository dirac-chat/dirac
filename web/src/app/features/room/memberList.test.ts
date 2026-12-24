import assert from 'node:assert/strict';
import test from 'node:test';
import { Member } from '../../../backend/protocol.gen';
import { MemberPowerTag } from '../../../types/matrix/room';
import {
  MEMBER_FILTERS,
  MEMBER_ORDERS,
  isMemberListHeader,
  memberGroup,
  memberListItems,
  memberSearchStrings,
  presenceSplitsMembers,
} from './memberList';
import { Presence } from '../../hooks/presenceState';

const member = (userId: string, fields: Partial<Member> = {}): Member => ({
  userId,
  membership: 'joined',
  powerLevel: 0,
  nameAmbiguous: false,
  ignored: false,
  ...fields,
});

const FOUNDER: MemberPowerTag = { name: 'Founder' };
const ADMIN: MemberPowerTag = { name: 'Admin' };
const MEMBER: MemberPowerTag = { name: 'Member' };

const describe = (items: ReturnType<typeof memberListItems>) =>
  items.map((item) => (isMemberListHeader(item) ? `${item.name} — ${item.count}` : item.userId));

test('members are listed under their power tags, the most powerful first', () => {
  const members = [
    member('@ada:example.org'),
    member('@bea:example.org', { powerLevel: 100 }),
    member('@cy:example.org', { powerLevel: undefined }),
    member('@dee:example.org'),
  ];
  const creators = new Set(['@cy:example.org']);
  const tag = (userId: string) => {
    if (creators.has(userId)) return FOUNDER;
    return userId === '@bea:example.org' ? ADMIN : MEMBER;
  };

  assert.deepEqual(describe(memberListItems(members, creators, tag)), [
    'Founder — 1',
    '@cy:example.org',
    'Admin — 1',
    '@bea:example.org',
    'Member — 2',
    '@ada:example.org',
    '@dee:example.org',
  ]);
});

test('members keep their order within a tag', () => {
  const members = [member('@zed:example.org'), member('@amy:example.org')];
  const items = memberListItems(members, new Set(), () => MEMBER);
  assert.deepEqual(describe(items), ['Member — 2', '@zed:example.org', '@amy:example.org']);
});

test('the orders sort by the name shown, and by user ID between equal names', () => {
  const members = [
    member('@carl:example.org'),
    member('@x:example.org', { displayName: 'bob' }),
    member('@b:example.org', { displayName: 'Alice' }),
    member('@a:example.org', { displayName: 'alice' }),
  ];
  const [aToZ, zToA] = MEMBER_ORDERS;
  const ids = (list: Member[]) => list.map((m) => m.userId);

  assert.deepEqual(ids([...members].sort(aToZ.compare)), [
    '@a:example.org',
    '@b:example.org',
    '@x:example.org',
    '@carl:example.org',
  ]);
  assert.deepEqual(ids([...members].sort(zToA.compare)), [
    '@carl:example.org',
    '@x:example.org',
    '@b:example.org',
    '@a:example.org',
  ]);
});

test('the filters tell memberships apart', () => {
  const members = [
    member('@in:example.org'),
    member('@invited:example.org', { membership: 'invited' }),
    member('@asked:example.org', { membership: 'knocked' }),
    member('@gone:example.org', { membership: 'left' }),
    member('@kicked:example.org', { membership: 'left', changedBy: '@mod:example.org' }),
    member('@out:example.org', { membership: 'banned', changedBy: '@mod:example.org' }),
  ];
  const matched = MEMBER_FILTERS.map((filter) => [
    filter.name,
    members.filter(filter.matches).map((m) => m.userId),
  ]);
  assert.deepEqual(matched, [
    ['Joined', ['@in:example.org']],
    ['Invited', ['@invited:example.org']],
    ['Asked to join', ['@asked:example.org']],
    ['Left', ['@gone:example.org']],
    ['Kicked', ['@kicked:example.org']],
    ['Banned', ['@out:example.org']],
  ]);
});

test('the date orders follow when each membership was set', () => {
  const members = [
    member('@middle:example.org', { membershipTs: 2000 }),
    member('@unknown:example.org'),
    member('@new:example.org', { membershipTs: 3000 }),
    member('@bea:example.org', { membershipTs: 1000 }),
    member('@amy:example.org', { membershipTs: 1000 }),
  ];
  const [, , newest, oldest] = MEMBER_ORDERS;
  const ids = (list: Member[]) => list.map((m) => m.userId);

  assert.equal(newest.name, 'Newest');
  assert.equal(oldest.name, 'Oldest');
  assert.deepEqual(ids([...members].sort(newest.compare)), [
    '@new:example.org',
    '@middle:example.org',
    '@amy:example.org',
    '@bea:example.org',
    '@unknown:example.org',
  ]);
  assert.deepEqual(ids([...members].sort(oldest.compare)), [
    '@unknown:example.org',
    '@amy:example.org',
    '@bea:example.org',
    '@middle:example.org',
    '@new:example.org',
  ]);
});

test('a search matches the user ID only when the query looks like one', () => {
  const ada = member('@ada:example.org', { displayName: 'Countess' });
  assert.deepEqual(memberSearchStrings(ada, 'count'), ['Countess', 'ada']);
  assert.deepEqual(memberSearchStrings(ada, '@ad'), ['Countess', '@ada:example.org']);
  assert.deepEqual(memberSearchStrings(member('@bo:example.org'), 'example.org:'), [
    'bo',
    '@bo:example.org',
  ]);
});

test('offline members follow everyone else, and then those nothing is known of', () => {
  const members = [
    member('@kzt:example.org'),
    member('@wob:example.org', { powerLevel: 100 }),
    member('@yrr:example.org'),
    member('@plo:example.org', { powerLevel: 100 }),
    member('@new:example.org'),
  ];
  const tag = (userId: string) =>
    userId === '@wob:example.org' || userId === '@plo:example.org' ? ADMIN : MEMBER;
  const presence = new Map<string, Presence | undefined>([
    ['@kzt:example.org', Presence.Online],
    ['@wob:example.org', Presence.Offline],
    ['@yrr:example.org', Presence.Offline],
    ['@plo:example.org', Presence.Unavailable],
    ['@new:example.org', undefined],
  ]);
  assert.deepEqual(
    describe(
      memberListItems(members, new Set(), tag, (userId) => memberGroup(presence.get(userId)))
    ),
    [
      'Admin — 1',
      '@plo:example.org',
      'Member — 1',
      '@kzt:example.org',
      'Offline — 2',
      '@wob:example.org',
      '@yrr:example.org',
      'Status unknown — 1',
      '@new:example.org',
    ]
  );
  assert.deepEqual(
    describe(memberListItems(members, new Set(), tag, () => undefined)),
    describe(memberListItems(members, new Set(), tag))
  );
});

test('offline members found by a search keep the chosen order', () => {
  // A search hands the members over by how well they match.
  const found = [
    member('@w9:example.org'),
    member('@d1:example.org'),
    member('@b2:example.org'),
    member('@r4:example.org'),
  ];
  const groupOf = (userId: string) => (userId === '@b2:example.org' ? undefined : 'offline');
  const zToA = MEMBER_ORDERS[1].compare;
  assert.deepEqual(describe(memberListItems(found, new Set(), () => MEMBER, groupOf, zToA)), [
    'Member — 1',
    '@b2:example.org',
    'Offline — 3',
    '@w9:example.org',
    '@r4:example.org',
    '@d1:example.org',
  ]);
});

test('the list splits only once the homeserver said of someone else that they are offline', () => {
  const me = '@me:example.org';
  const ada = '@ada:example.org';
  const bea = '@bea:example.org';
  const splits = (
    entries: [string, Presence | undefined][],
    inView = entries.map(([userId]) => userId),
    already = false,
    keepsPresence = false
  ) => presenceSplitsMembers(new Map(entries), inView, me, already, keepsPresence);

  assert.equal(splits([]), false);
  // A homeserver without presence: the account itself, and whoever writes.
  assert.equal(
    splits([
      [me, Presence.Online],
      [ada, Presence.Online],
      [bea, undefined],
    ]),
    false
  );
  // An answer about the account itself says nothing of anyone else.
  assert.equal(
    splits([
      [me, Presence.Offline],
      [ada, undefined],
    ]),
    false
  );
  assert.equal(
    splits([
      [me, Presence.Online],
      [ada, Presence.Offline],
    ]),
    true
  );
  // Not while someone in view is still to be answered for.
  assert.equal(splits([[ada, Presence.Offline]], [ada, bea]), false);
  // Once split, it stays so: nobody moves back for an answer read again.
  assert.equal(splits([[ada, Presence.Online]], [ada], true), true);
  assert.equal(splits([], [], true), true);
  // Opened again where the homeserver said so before: laid out as it was,
  // once there are answers.
  assert.equal(splits([[ada, undefined]], [ada], false, true), true);
  assert.equal(splits([[ada, undefined]], [ada, bea], false, true), false);
  assert.equal(splits([], [], false, true), false);
});
