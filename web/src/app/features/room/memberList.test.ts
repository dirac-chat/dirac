import assert from 'node:assert/strict';
import test from 'node:test';
import { Member } from '../../../backend/protocol.gen';
import { MemberPowerTag } from '../../../types/matrix/room';
import {
  MEMBER_FILTERS,
  MEMBER_ORDERS,
  isMemberListHeader,
  memberListItems,
  memberSearchStrings,
} from './memberList';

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
    member('@asked:example.org', { membership: 'invited' }),
    member('@gone:example.org', { membership: 'left' }),
    member('@out:example.org', { membership: 'banned' }),
  ];
  const matched = MEMBER_FILTERS.map((filter) => [
    filter.name,
    members.filter(filter.matches).map((m) => m.userId),
  ]);
  assert.deepEqual(matched, [
    ['Joined', ['@in:example.org']],
    ['Invited', ['@asked:example.org']],
    ['Left', ['@gone:example.org']],
    ['Banned', ['@out:example.org']],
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

test('offline members follow everyone else under their own heading', () => {
  const members = [
    member('@kzt:example.org'),
    member('@wob:example.org', { powerLevel: 100 }),
    member('@yrr:example.org'),
    member('@plo:example.org', { powerLevel: 100 }),
  ];
  const tag = (userId: string) =>
    userId === '@wob:example.org' || userId === '@plo:example.org' ? ADMIN : MEMBER;
  const offline = new Set(['@wob:example.org', '@yrr:example.org']);
  assert.deepEqual(
    describe(memberListItems(members, new Set(), tag, (userId) => offline.has(userId))),
    [
      'Admin — 1',
      '@plo:example.org',
      'Member — 1',
      '@kzt:example.org',
      'Offline — 2',
      '@wob:example.org',
      '@yrr:example.org',
    ]
  );
  assert.deepEqual(
    describe(memberListItems(members, new Set(), tag, () => false)),
    describe(memberListItems(members, new Set(), tag))
  );
});

test('offline members found by a search keep the chosen order', () => {
  // A search hands the members over by how well they match.
  const found = [
    member('@vex:example.org'),
    member('@gru:example.org'),
    member('@hal:example.org'),
    member('@qin:example.org'),
  ];
  const online = new Set(['@hal:example.org']);
  const isOffline = (userId: string) => !online.has(userId);
  const zToA = MEMBER_ORDERS[1].compare;
  assert.deepEqual(describe(memberListItems(found, new Set(), () => MEMBER, isOffline, zToA)), [
    'Member — 1',
    '@hal:example.org',
    'Offline — 3',
    '@vex:example.org',
    '@qin:example.org',
    '@gru:example.org',
  ]);
});
