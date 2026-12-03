import assert from 'node:assert/strict';
import test from 'node:test';
import { getRoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import {
  AccessIO,
  allowedSpaces,
  canChangeJoinRule,
  JoinRulesContent,
  joinRulesToSave,
  spacesLetIn,
  spacesLine,
  Subspaces,
} from './restrictedAllow';

const VIA = { via: ['example.org'] };
const NONE: Subspaces = new Map();
const member = (roomId: string) => ({ type: 'm.room_membership', room_id: roomId });

/** The homeserver as it is at the save. */
const homeserver = (state: {
  parents?: Record<string, unknown>;
  /** What each space says about the room; `null` for a space the account is not in. */
  children?: Record<string, unknown>;
  rules?: JoinRulesContent;
  failing?: boolean;
  /** What a space says about a subspace, as "space/subspace". */
  links?: Record<string, unknown>;
  /** The rooms the account is in; every space it can read by default. */
  joined?: string[];
}): AccessIO => ({
  readParents: async () => {
    if (state.failing) throw new Error('timed out');
    return Object.entries(state.parents ?? {}).map(([key, content]) => ({
      state_key: key,
      content,
    }));
  },
  readChild: async (spaceId) =>
    (state.children ?? {})[spaceId] as Awaited<ReturnType<AccessIO['readChild']>>,
  readLink: async (spaceId, childId) =>
    (state.links ?? {})[`${spaceId}/${childId}`] as Awaited<ReturnType<AccessIO['readLink']>>,
  readJoinRules: async () => state.rules,
  readJoined: async () =>
    new Set(
      state.joined ??
        Object.entries(state.children ?? {})
          .filter(([, content]) => content !== null)
          .map(([spaceId]) => spaceId)
    ),
});

test('the parents the room names, and that list it, are the ones allowed', async () => {
  const io = homeserver({
    parents: { '!wing': VIA, '!annex': VIA },
    children: { '!wing': VIA, '!guild': VIA, '!annex': {} },
  });
  // The settings were opened in the guild, which lists the room, but the room
  // names the wing: the guild gets no entry. The annex removed its link.
  assert.deepEqual(await allowedSpaces(io, '!guild', new Map([['!wing', ['!guild']]])), ['!wing']);
});

test('a room that names no parent takes the open space and the spaces below it that list it', async () => {
  const io = homeserver({
    children: { '!wing': VIA, '!guild': VIA, '!far': {} },
    links: { '!guild/!wing': VIA, '!guild/!far': VIA },
  });
  const below = new Map([
    ['!wing', ['!guild']],
    ['!far', ['!guild']],
  ]);
  assert.deepEqual(await allowedSpaces(io, '!guild', below), ['!wing', '!guild']);
});

test('a cleared, redacted or serverless parent event names no space', async () => {
  const io = homeserver({
    parents: { '!guild': {}, '!wing': { via: ['not a server'] } },
    children: { '!guild': VIA, '!wing': VIA },
  });
  assert.deepEqual(await allowedSpaces(io, '!guild', NONE), ['!guild']);
});

test('a parent the account cannot see gives way, as before, to the open space that lists the room', async () => {
  const io = homeserver({
    parents: { '!hidden': VIA },
    children: { '!hidden': null, '!guild': VIA, '!wing': VIA },
    links: { '!guild/!wing': VIA },
  });
  assert.deepEqual(await allowedSpaces(io, '!guild', new Map([['!wing', ['!guild']]])), [
    '!wing',
    '!guild',
  ]);
});

test('a space the account is not in is not put in the place of a parent', async () => {
  const io = homeserver({
    parents: { '!hidden': VIA },
    children: { '!hidden': null, '!guild': VIA, '!wing': VIA },
    links: { '!guild/!wing': VIA },
    joined: ['!wing'],
  });
  await assert.rejects(
    allowedSpaces(io, '!guild', new Map([['!wing', ['!guild']]])),
    /in no space whose members it could let in/
  );
});

test('the settings name the spaces the saved rule lets in', () => {
  assert.deepEqual(
    spacesLetIn({
      join_rule: 'restricted',
      allow: [member('!wing'), { type: 'org.example.grant', room_id: '!x' }, member('!guild')],
    }),
    ['!wing', '!guild']
  );
  assert.deepEqual(spacesLetIn({ join_rule: 'invite', allow: [member('!wing')] }), []);
  assert.equal(spacesLine(['Fleet']), 'Members of Fleet can join.');
  assert.equal(
    spacesLine(['Fleet', 'Wreck', 'Keel']),
    'Members of Fleet, Wreck and Keel can join.'
  );
  assert.equal(spacesLine([]), undefined);
});

test('a rule that would let no space in is refused', async () => {
  await assert.rejects(
    allowedSpaces(homeserver({ children: { '!guild': {} } }), '!guild', NONE),
    /in no space whose members it could let in/
  );
});

test('a read that fails saves nothing', async () => {
  await assert.rejects(
    joinRulesToSave(homeserver({ failing: true }), 'restricted', '!guild', NONE),
    /timed out/
  );
});

test('the saved rule keeps what the homeserver has, and adds only the spaces it is about', async () => {
  const other = { type: 'org.example.grant', room_id: '!x' };
  const io = homeserver({
    parents: { '!wing': VIA },
    children: { '!wing': VIA },
    rules: {
      join_rule: 'restricted',
      allow: [member('!elsewhere'), other],
      'org.example.note': 'kept',
    },
  });
  assert.deepEqual(await joinRulesToSave(io, 'knock_restricted', '!guild', NONE), {
    join_rule: 'knock_restricted',
    allow: [member('!elsewhere'), other, member('!wing')],
    'org.example.note': 'kept',
  });
});

test('entries left from a rule that was not in force are not brought into force', async () => {
  const io = homeserver({
    parents: { '!wing': VIA },
    children: { '!wing': VIA },
    rules: { join_rule: 'invite', allow: [member('!old')] },
  });
  assert.deepEqual(await joinRulesToSave(io, 'restricted', '!guild', NONE), {
    join_rule: 'restricted',
    allow: [member('!wing')],
  });
});

test('a rule that does not follow spaces changes only the rule', async () => {
  const io = homeserver({ rules: { join_rule: 'restricted', allow: [member('!wing')] } });
  assert.deepEqual(await joinRulesToSave(io, 'invite', '!guild', NONE), {
    join_rule: 'invite',
    allow: [member('!wing')],
  });
});

test('who may change the join rule is decided by the join rule event, not history visibility', () => {
  const permissions = getRoomPermissionsAPI(new Set(), {
    users: { '@mod:example.org': 50 },
    events: { 'm.room.join_rules': 50, 'm.room.history_visibility': 100 },
    state_default: 50,
  });
  assert.equal(canChangeJoinRule(permissions, '@mod:example.org'), true);
  const strict = getRoomPermissionsAPI(new Set(), {
    users: { '@mod:example.org': 50 },
    events: { 'm.room.join_rules': 100, 'm.room.history_visibility': 50 },
    state_default: 50,
  });
  assert.equal(canChangeJoinRule(strict, '@mod:example.org'), false);
});

test('a join rule event without a rule is not taken for one, and nothing is saved', async () => {
  const io = homeserver({ parents: { '!wing': VIA }, children: { '!wing': VIA }, rules: {} });
  await assert.rejects(joinRulesToSave(io, 'restricted', '!guild', NONE), /could not be told/);
  await assert.rejects(joinRulesToSave(io, 'invite', '!guild', NONE), /could not be told/);
});

test('a parent the account left is not checked: what it shows is from when the account left', async () => {
  const io = homeserver({
    parents: { '!left': VIA, '!wing': VIA },
    // The homeserver answers with the child link from when the account left.
    children: { '!left': VIA, '!wing': VIA },
    joined: ['!wing'],
  });
  assert.deepEqual(await allowedSpaces(io, '!guild', NONE), ['!wing']);
  await assert.rejects(
    allowedSpaces(
      homeserver({ parents: { '!left': VIA }, children: { '!left': VIA }, joined: [] }),
      '!guild',
      NONE
    ),
    /in no space whose members it could let in/
  );
});

test('a subspace counts only while the spaces above it still link to it', async () => {
  // The synced tree still shows the wing and the deck below the guild, but
  // the guild removed the wing; the loft is reached through the deck.
  const io = homeserver({
    children: { '!wing': VIA, '!loft': VIA },
    links: { '!guild/!wing': {}, '!guild/!deck': VIA, '!deck/!loft': VIA },
    joined: ['!guild', '!wing', '!deck', '!loft'],
  });
  const below = new Map([
    ['!wing', ['!guild']],
    ['!deck', ['!guild']],
    ['!loft', ['!deck']],
  ]);
  assert.deepEqual(await allowedSpaces(io, '!guild', below), ['!loft']);
});
