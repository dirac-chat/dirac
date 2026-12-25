import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  IPowerLevels,
  PermissionLocation,
  applyPermissionPower,
  firstLevels,
  getPermissionPower,
  readPowerLevel,
} from './usePowerLevels';
import { getRoomPermissionsAPI } from './useRoomPermissions';
import { privilegedCreators } from './useRoomDetails';

const ADA = '@ada:example.org';
const BRAM = '@bram:example.org';
const TOPIC = 'm.room.topic';
const MESSAGE = 'm.room.message';

/** Every place of the levels, read at once. */
const all = (levels: IPowerLevels) => ({
  ada: readPowerLevel.user(levels, ADA),
  others: readPowerLevel.user(levels, undefined),
  message: readPowerLevel.event(levels, MESSAGE),
  anyMessage: readPowerLevel.event(levels, undefined),
  topic: readPowerLevel.state(levels, TOPIC),
  anyState: readPowerLevel.state(levels, undefined),
  invite: readPowerLevel.action(levels, 'invite'),
  redact: readPowerLevel.action(levels, 'redact'),
  kick: readPowerLevel.action(levels, 'kick'),
  ban: readPowerLevel.action(levels, 'ban'),
  history: readPowerLevel.action(levels, 'historical'),
  everyone: readPowerLevel.notification(levels, 'room'),
});
const USUAL = {
  ada: 0,
  others: 0,
  message: 0,
  anyMessage: 0,
  topic: 50,
  anyState: 50,
  invite: 0,
  redact: 50,
  kick: 50,
  ban: 50,
  history: 0,
  everyone: 50,
};
const as = <T>(value: unknown) => value as T;

const TABLE: [what: string, levels: IPowerLevels, read: Partial<typeof USUAL>][] = [
  ['nothing written', {}, {}],
  ['empty lists', { events: {}, users: {}, notifications: {} }, {}],
  [
    'the defaults of the room',
    { users_default: 5, events_default: 10, state_default: 60 },
    { ada: 5, others: 5, message: 10, anyMessage: 10, topic: 60, anyState: 60 },
  ],
  [
    'levels of their own',
    { users: { [ADA]: 100 }, events: { [MESSAGE]: 20, [TOPIC]: 70 }, notifications: { room: 1 } },
    { ada: 100, message: 20, topic: 70, everyone: 1 },
  ],
  [
    'zero is a level, and so is one below it',
    { state_default: 0, kick: 0, ban: -1, users: { [ADA]: -5 }, users_default: 10 },
    { ada: -5, others: 10, topic: 0, anyState: 0, kick: 0, ban: -1 },
  ],
  [
    'every action',
    { invite: 1, redact: 2, kick: 3, ban: 4, historical: 6 },
    { invite: 1, redact: 2, kick: 3, ban: 4, history: 6 },
  ],
  [
    'levels written as text, as old rooms may',
    as({ users: { [ADA]: '100' }, users_default: '5', events: { [TOPIC]: ' 70 ' }, kick: '+60' }),
    { ada: 100, others: 5, topic: 70, kick: 60 },
  ],
  [
    'what is no level counts as not written',
    as({
      users: { [ADA]: 'king' },
      users_default: null,
      events_default: {},
      state_default: '',
      events: { [TOPIC]: [100] },
      ban: true,
      notifications: null,
    }),
    {},
  ],
];

TABLE.forEach(([what, levels, read]) => {
  test(`levels read: ${what}`, () => {
    const before = structuredClone(levels);
    assert.deepEqual(all(levels), { ...USUAL, ...read });
    assert.deepEqual(levels, before, 'reading changes nothing');
  });
});

const PLACES: [PermissionLocation, IPowerLevels][] = [
  [{ user: true }, { users_default: 7 }],
  [{ user: true, key: ADA }, { users: { [ADA]: 7 } }],
  [{ action: true, key: 'kick' }, { kick: 7 }],
  [{ notification: true, key: 'room' }, { notifications: { room: 7 } }],
  [{ state: true }, { state_default: 7 }],
  [{ state: true, key: TOPIC }, { events: { [TOPIC]: 7 } }],
  [{}, { events_default: 7 }],
  [{ key: MESSAGE }, { events: { [MESSAGE]: 7 } }],
];

PLACES.forEach(([place, written]) => {
  test(`a level is written where it is read: ${JSON.stringify(place)}`, () => {
    const levels: IPowerLevels = {};
    applyPermissionPower(levels, place, 7);
    assert.deepEqual(levels, written, 'in the levels given');
    assert.equal(getPermissionPower(levels, place), 7);

    // Whatever else the room has stays, also what we do not know.
    const others = {
      users: { [BRAM]: 50 },
      events: { 'org.example.more': 3 },
      notifications: { 'org.example.more': 4 },
      'org.example.more': { kept: true },
    };
    const full = as<IPowerLevels>(structuredClone(others));
    const answer = applyPermissionPower(full, place, 7);
    assert.equal(answer, full);
    assert.equal(getPermissionPower(full, place), 7);
    assert.equal(full.users?.[BRAM], 50);
    assert.equal(full.events?.['org.example.more'], 3);
    assert.equal(full.notifications?.['org.example.more'], 4);
    assert.deepEqual((full as Record<string, unknown>)['org.example.more'], { kept: true });
  });
});

test('creators stand above every level from room version 12 on, and are named before it', () => {
  const levels: IPowerLevels = { users: { [BRAM]: 100 }, ban: 100, events: { [TOPIC]: 1000 } };
  const may = (version: string | undefined, userId: string) => {
    const api = getRoomPermissionsAPI(privilegedCreators({ version, creators: [ADA] }), levels);
    return [
      api.action('ban', userId),
      api.stateEvent(TOPIC, userId),
      api.stateEvent('m.room.name', userId),
      api.event(MESSAGE, userId),
    ];
  };
  assert.deepEqual(may('12', ADA), [true, true, true, true]);
  assert.deepEqual(may('11', ADA), [false, false, false, true]);
  assert.deepEqual(may(undefined, ADA), [false, false, false, true]);
  assert.deepEqual(may('12', BRAM), [true, false, true, true]);
  assert.deepEqual(firstLevels([ADA, BRAM]), { users: { [ADA]: 100, [BRAM]: 100 } });
  assert.deepEqual(firstLevels([]), { users: {} });
});
