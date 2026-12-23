import test from 'node:test';
import assert from 'node:assert/strict';
import { addressesOf, typedAddress, withAlso, withMain, withoutAddress } from './access/addressList';
import { allowedRooms, joinRuleOf, spacesListing, takesRule, withRule } from './access/rules';
import { ROOM_PERMISSIONS, levelsNow, locksOut, withChosen } from './permissions';
import { levelsOffered, roleFrom, roleTags } from './roles';

const MAIN = '#main:example.org';
const TWO = '#two:example.org';

test('an address is shown once, whatever shape the event has', () => {
  assert.deepEqual(
    addressesOf({ alias: MAIN, alt_aliases: [TWO, MAIN] }, [TWO, '#z:example.org']),
    [
      { alias: MAIN, shown: 'main', local: false },
      { alias: TWO, shown: 'also', local: true },
      { alias: '#z:example.org', shown: undefined, local: true },
    ]
  );
  assert.deepEqual(addressesOf({ alias: null, alt_aliases: 'text' }, []), []);
});

test('changing what is shown keeps the rest of the event', () => {
  const event = { alias: MAIN, alt_aliases: [TWO], extra: 1 };
  assert.deepEqual(withMain(event, TWO), { alias: TWO, alt_aliases: [MAIN], extra: 1 });
  assert.deepEqual(withoutAddress(event, MAIN), { alt_aliases: [TWO], extra: 1 });
  assert.deepEqual(withoutAddress(event, TWO), { alias: MAIN, extra: 1 });
  assert.deepEqual(withAlso({ extra: 1 }, TWO), { alt_aliases: [TWO], extra: 1 });
  assert.equal(withAlso(event, MAIN), event);
});

test('an address is typed with or without what is around its name', () => {
  assert.deepEqual(typedAddress(' night sky ', 'example.org'), { alias: '#night-sky:example.org' });
  assert.deepEqual(typedAddress('#sky:example.org', 'example.org'), { alias: '#sky:example.org' });
  assert.match(JSON.stringify(typedAddress('#sky:other.org', 'example.org')), /ends with/);
  assert.match(JSON.stringify(typedAddress(' # ', 'example.org')), /Type a name/);
});

test('a rule that follows spaces keeps what it let in, and adds what is new', () => {
  const other = { type: 'org.example.rule', extra: true };
  const night = { type: 'm.room_membership', room_id: '!night:example.org' };
  const event = { join_rule: 'restricted', allow: [other, night], extra: 1 };
  assert.deepEqual(
    withRule(event, 'knock_restricted', ['!night:example.org', '!day:example.org']),
    {
      join_rule: 'knock_restricted',
      allow: [other, night, { type: 'm.room_membership', room_id: '!day:example.org' }],
      extra: 1,
    }
  );
  const old = { join_rule: 'invite', allow: [night] };
  assert.deepEqual(allowedRooms(withRule(old, 'restricted', ['!day:example.org'])), [
    '!day:example.org',
  ]);
  assert.deepEqual(withRule(event, 'public', []), { ...event, join_rule: 'public' });
  assert.equal(joinRuleOf({}), 'invite');
  assert.equal(joinRuleOf({ join_rule: 'private' }), 'invite');
  assert.equal(joinRuleOf({ join_rule: 'org.example' }), undefined);
  assert.equal(takesRule('7', 'restricted'), false);
  assert.equal(takesRule('10', 'knock_restricted'), true);
  assert.equal(takesRule('org.example.new', 'knock_restricted'), true);
});

test('only spaces that list the room now count', async () => {
  const child: Record<string, object | undefined> = {
    one: { via: ['example.org'] },
    gone: {},
    refused: undefined,
  };
  assert.deepEqual(
    await spacesListing(['one', 'gone', 'refused'], async (space) => child[space] as never),
    ['one']
  );
});

const ALL = ROOM_PERMISSIONS.flatMap(({ permissions }) => permissions);
const line = (id: string) => ALL.find((one) => one.id === id) ?? ALL[0];

test('applying writes the levels chosen and nothing else', () => {
  // Somebody made banning harder since the page was opened.
  const now = { users: { '@a:example.org': 100 }, ban: 100, extra: true } as never;
  assert.deepEqual(withChosen(now, ALL, { invite: 50 }), {
    users: { '@a:example.org': 100 },
    ban: 100,
    invite: 50,
    extra: true,
  });
  // A default that is chosen again is not written out.
  assert.deepEqual(withChosen(now, ALL, { invite: 0 }), now);
  assert.deepEqual(withChosen({ events: 'odd' } as never, ALL, { react: 50, everyone: 0 }), {
    events: { 'm.reaction': 50 },
    notifications: { room: 0 },
  });
});

test('a line of several shows each level until one is chosen for all', () => {
  const levels = { events: { 'm.room.name': 100 } };
  assert.deepEqual(levelsNow(levels, line('profile')), [50, 100]);
  assert.deepEqual(levelsNow(withChosen(levels, ALL, { profile: 100 }), line('profile')), [100]);
});

test('locking oneself out is noticed, and founders cannot', () => {
  const levels = { users: { '@me:example.org': 50 }, events: { 'm.room.power_levels': 50 } };
  const next = withChosen(levels, ALL, { levels: 100 });
  assert.equal(locksOut(levels, '@me:example.org', false), false);
  assert.equal(locksOut(next, '@me:example.org', false), true);
  assert.equal(locksOut(next, '@me:example.org', true), false);
});

test('levels are named, and the usual ones are always there', () => {
  const levels = { events: { 'm.room.tombstone': 150 }, users: { '@a:example.org': 60 } };
  const tags = roleTags({ 60: { name: 'Helper', color: '#123456' }, 10: null }, levels);
  assert.deepEqual(levelsOffered(tags, levels, true), [150, 100, 60, 50, 0]);
  const name = (level: number, founders = true) => roleFrom(level, tags, levels, founders).name;
  assert.deepEqual(
    [150, 100, 60, 50, 0].map((level) => name(level)),
    ['Founders', 'Admins', 'Helper', 'Moderators', 'Everyone']
  );
});
