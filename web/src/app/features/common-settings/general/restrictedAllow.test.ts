import assert from 'node:assert/strict';
import test from 'node:test';
import { getRoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { canChangeJoinRule, restrictedAllow } from './restrictedAllow';

const VIA = { via: ['example.org'] };
const listedIn = new Set(['!guild', '!wing']);

test('the parents the room names now are the ones allowed', async () => {
  const allow = await restrictedAllow(
    async () => [{ state_key: '!wing', content: VIA }],
    listedIn,
    '!guild',
    ['!wing']
  );
  assert.deepEqual(allow, ['!wing']);
});

test('a room that names no parent takes the open space and the spaces below it', async () => {
  const allow = await restrictedAllow(async () => [], listedIn, '!guild', ['!wing']);
  assert.deepEqual(allow, ['!wing', '!guild']);
});

test('the parents are read when the rule is saved, and a failed read saves nothing', async () => {
  let reads = 0;
  const read = async () => {
    reads += 1;
    return [{ state_key: '!wing', content: VIA }];
  };
  await restrictedAllow(read, listedIn, '!guild', []);
  assert.equal(reads, 1);
  await assert.rejects(
    restrictedAllow(
      async () => {
        throw new Error('timed out');
      },
      listedIn,
      '!guild',
      []
    ),
    /timed out/
  );
});

test('a cleared or redacted parent event names no space', async () => {
  const allow = await restrictedAllow(
    async () => [
      { state_key: '!guild', content: {} },
      { state_key: '!wing', content: { via: [''] } },
    ],
    listedIn,
    '!guild',
    ['!wing']
  );
  // Neither parent is valid, so it is as if the room named none.
  assert.deepEqual(allow, ['!wing', '!guild']);
});

test('a restricted rule that would let no space in is refused', async () => {
  await assert.rejects(
    restrictedAllow(
      async () => [{ state_key: '!elsewhere', content: VIA }],
      listedIn,
      undefined,
      []
    ),
    /in no space whose members it could let in/
  );
  await assert.rejects(
    restrictedAllow(async () => [{ state_key: '!guild', content: {} }], new Set(), '!guild', []),
    /left as it was/
  );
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
