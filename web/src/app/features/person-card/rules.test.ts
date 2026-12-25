import assert from 'node:assert/strict';
import test from 'node:test';
import type { Membership } from '../../../backend/protocol.gen';
import {
  askBeforeRole,
  inListOrder,
  mayShowBanner,
  menuOf,
  outranks,
  rightsOver,
  rolesToGive,
  standingOf,
  withRole,
} from './rules';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';

test('a person stands to the room as their membership says', () => {
  const of = (membership: Membership, by?: string) =>
    standingOf({ userId: ADA, membership, changedBy: by });
  assert.equal(of('joined'), 'here');
  assert.equal(of('invited', BRAM), 'invited');
  assert.equal(of('banned', BRAM), 'banned');
  assert.equal(of('left', BRAM), 'kicked');
  assert.equal(of('left', ADA), 'away', 'who left by themselves was not kicked');
  assert.equal(of('left'), 'away');
  assert.equal(of('knocked'), 'asking');
  assert.equal(standingOf(undefined), 'away', 'someone the room does not know');
});

test('a banner shows for those in the room, unless something hides it', () => {
  const shown = {
    own: false,
    membership: 'joined' as const,
    blocked: false,
    mediaHidden: false,
    picturesLoad: true,
    serverHasFields: true,
  };
  assert.equal(mayShowBanner(shown), true);
  assert.equal(mayShowBanner({ ...shown, membership: 'invited' }), true);
  assert.equal(mayShowBanner({ ...shown, membership: 'knocked' }), true);
  assert.equal(mayShowBanner({ ...shown, membership: 'left' }), false);
  assert.equal(mayShowBanner({ ...shown, membership: 'banned' }), false);
  assert.equal(mayShowBanner({ ...shown, membership: undefined }), false);
  assert.equal(mayShowBanner({ ...shown, blocked: true }), false);
  assert.equal(mayShowBanner({ ...shown, mediaHidden: true }), false);
  assert.equal(mayShowBanner({ ...shown, picturesLoad: false }), false);
  assert.equal(mayShowBanner({ ...shown, serverHasFields: false }), false);
  const own = { ...shown, own: true };
  assert.equal(mayShowBanner({ ...own, picturesLoad: false }), true, "one's own always");
  assert.equal(mayShowBanner({ ...own, serverHasFields: false }), false);
});

test('power decides, and creators have all of it', () => {
  assert.equal(outranks(50, 0), true);
  assert.equal(outranks(50, 50), false);
  assert.equal(outranks(Infinity, 100), true);
  assert.equal(outranks(Infinity, Infinity), false);
});

test('what one may do needs the right and more power than the person', () => {
  const all = { invite: true, kick: true, ban: true, levels: true };
  const over = { own: false, ownPower: 50, theirPower: 0, can: all };
  assert.deepEqual(rightsOver(over), {
    invite: true,
    kick: true,
    ban: true,
    unban: true,
    role: true,
  });
  assert.deepEqual(rightsOver({ ...over, theirPower: 50 }), {
    invite: true,
    kick: false,
    ban: false,
    unban: false,
    role: false,
  });
  assert.deepEqual(rightsOver({ ...over, can: { ...all, kick: false, levels: false } }), {
    invite: true,
    kick: false,
    ban: true,
    unban: false,
    role: false,
  });
  assert.deepEqual(rightsOver({ ...over, can: { ...all, ban: false } }), {
    invite: true,
    kick: true,
    ban: false,
    unban: false,
    role: true,
  });
});

test('of oneself one may only change the role, and a creator nobody', () => {
  const can = { invite: true, kick: true, ban: true, levels: true };
  const nothing = { invite: false, kick: false, ban: false, unban: false };
  assert.deepEqual(rightsOver({ own: true, ownPower: 100, theirPower: 100, can }), {
    ...nothing,
    role: true,
  });
  assert.deepEqual(rightsOver({ own: true, ownPower: Infinity, theirPower: Infinity, can }), {
    ...nothing,
    role: false,
  });
  assert.equal(
    rightsOver({ own: false, ownPower: Infinity, theirPower: Infinity, can }).role,
    false
  );
});

test("roles are given up to one's own", () => {
  assert.deepEqual(rolesToGive([0, 50, 100, 50], 50), [50, 0]);
  assert.deepEqual(rolesToGive([0, 50, 100, 150], Infinity), [150, 100, 50, 0]);
});

test('only what one cannot take back is asked first', () => {
  const change = { own: false, from: 0, to: 50, ownPower: 100 };
  assert.equal(askBeforeRole(change), undefined);
  assert.equal(askBeforeRole({ ...change, to: 100 }), 'equal');
  assert.equal(askBeforeRole({ ...change, to: 100, ownPower: Infinity }), undefined);
  assert.equal(askBeforeRole({ own: true, from: 100, to: 0, ownPower: 100 }), 'resign');
  assert.equal(askBeforeRole({ own: true, from: 100, to: 100, ownPower: 100 }), undefined);
});

test('a role changes one entry of the power levels and nothing else', () => {
  const content = { ban: 60, users: { [ADA]: 100 }, 'org.example.own': { kept: true } };
  assert.deepEqual(withRole(content, BRAM, 50, [ADA]), {
    ban: 60,
    users: { [ADA]: 100, [BRAM]: 50 },
    'org.example.own': { kept: true },
  });
  assert.deepEqual(content.users, { [ADA]: 100 }, 'what was read stays as it is');
  assert.deepEqual(withRole({ ban: 60 }, BRAM, 50, [ADA]), { ban: 60, users: { [BRAM]: 50 } });
  assert.deepEqual(
    withRole(undefined, BRAM, 50, [ADA]),
    { users: { [ADA]: 100, [BRAM]: 50 } },
    'without power levels the creator keeps theirs'
  );
});

test('the menu has only what can be done', () => {
  const person = {
    own: false,
    verifiable: false,
    mediaHidden: false,
    mentionsBlocked: false,
    blocked: false,
    standing: 'here' as const,
    rights: { kick: false, ban: false },
  };
  const about = ['copyLink', 'serverRooms', 'openServer'];
  assert.deepEqual(menuOf(person), [
    about,
    ['hideMedia', 'blockMentions', 'block', 'report'],
    ['permissions'],
  ]);
  assert.deepEqual(
    menuOf({
      ...person,
      verifiable: true,
      mediaHidden: true,
      mentionsBlocked: true,
      blocked: true,
      rights: { kick: true, ban: true },
    }),
    [
      [...about, 'verify'],
      ['showMedia', 'allowMentions', 'unblock', 'report'],
      ['permissions', 'kick', 'ban'],
    ]
  );
  const rights = { kick: true, ban: true };
  const roomOf = (standing: 'kicked' | 'away' | 'banned' | 'invited') =>
    menuOf({ ...person, standing, rights })[2];
  assert.deepEqual(roomOf('kicked'), ['permissions', 'ban']);
  assert.deepEqual(roomOf('away'), ['permissions', 'ban']);
  // An invitation is taken back on the card itself.
  assert.deepEqual(roomOf('invited'), ['permissions', 'ban']);
  assert.deepEqual(roomOf('banned'), ['permissions']);
});

test("one's own menu is about the link, the server and the room", () => {
  assert.deepEqual(
    menuOf({
      own: true,
      verifiable: true,
      mediaHidden: false,
      mentionsBlocked: false,
      blocked: false,
      standing: 'here',
      rights: { kick: true, ban: true },
    }),
    [['copyLink', 'serverRooms', 'openServer'], ['permissions']]
  );
});

test('mutual rooms are listed by kind, then by name', () => {
  const room = (name: string, isSpace = false, isDirect = false) => ({
    roomId: `!${name}:example.org`,
    name,
    isSpace,
    isDirect,
  });
  const rooms = [
    room('Ada', false, true),
    room('Harbor'),
    room('Attic'),
    room('Makers', true),
    room('Crafts', true),
  ];
  assert.deepEqual(
    inListOrder(rooms).map(({ name }) => name),
    ['Crafts', 'Makers', 'Attic', 'Harbor', 'Ada']
  );
});
