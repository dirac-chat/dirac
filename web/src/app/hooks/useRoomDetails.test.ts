import test from 'node:test';
import assert from 'node:assert/strict';
import { levelsOf, mayDeleteOthers, privilegedCreators } from './useRoomDetails';
import { getRoomPermissionsAPI } from './useRoomPermissions';

const creators = ['@founder:example.org', '@cofounder:example.org'];

test('creators hold power of their own from room version 12 on', () => {
  assert.deepEqual([...privilegedCreators({ version: '12', creators })], creators);
});

test('creators of an older room are ordinary users with their level', () => {
  ['1', '6', '10', '11'].forEach((version) => {
    assert.equal(privilegedCreators({ version, creators }).size, 0, version);
  });
});

test('a room whose version is not known yet has no privileged creators', () => {
  assert.equal(privilegedCreators({ creators }).size, 0);
  assert.equal(privilegedCreators(undefined).size, 0);
});

test('the creator of an older room without an event for its levels has 100', () => {
  const none = { creators };
  const old = levelsOf({ ...none, version: '10' });
  assert.deepEqual(old, { users: { [creators[0]]: 100, [creators[1]]: 100 } });
  assert.equal(levelsOf({ ...none, version: '10' }), old, 'the same object for the same room');
  const { stateEvent, action } = getRoomPermissionsAPI(
    privilegedCreators({ version: '10', creators }),
    old
  );
  assert.equal(stateEvent('m.room.name', creators[0]), true);
  assert.equal(action('ban', creators[0]), true);
  assert.equal(action('ban', '@guest:example.org'), false);
});

test('an empty event, and levels that could not be read, give the creator nothing', () => {
  const holds = (fields: { powerLevels?: object; powerLevelsUnread?: boolean }) => {
    const levels = levelsOf({ version: '10', creators, ...fields } as Parameters<
      typeof levelsOf
    >[0]);
    const { action, event } = getRoomPermissionsAPI(new Set(), levels);
    return [action('ban', creators[0]), event('m.room.message', creators[0])];
  };
  assert.deepEqual(holds({}), [true, true]);
  assert.deepEqual(holds({ powerLevels: {} }), [false, true]);
  assert.deepEqual(holds({ powerLevelsUnread: true }), [false, true]);
});

test('levels that are written, and creators above every level, stay as they are', () => {
  const powerLevels = { ban: 60 };
  assert.equal(levelsOf({ version: '10', creators, powerLevels }), powerLevels);
  assert.deepEqual(levelsOf({ version: '12', creators }), {});
  assert.deepEqual(levelsOf({ creators }), {}, 'while the version is not known');
  assert.deepEqual(levelsOf(undefined), {});
});

test("others' messages are deleted by who may delete, and may send that", () => {
  const may = (powerLevels: Record<string, unknown>) => {
    const { event, action } = getRoomPermissionsAPI(new Set(), {
      users: { '@mod:example.org': 50 },
      ...powerLevels,
    });
    return mayDeleteOthers({
      event: (type) => event(type, '@mod:example.org'),
      action: (one) => action(one, '@mod:example.org'),
    });
  };
  assert.equal(may({}), true);
  assert.equal(may({ redact: 60 }), false);
  assert.equal(may({ events: { 'm.room.redaction': 60 } }), false);
  assert.equal(may({ events_default: 60 }), false);
  assert.equal(may({ events_default: 60, events: { 'm.room.redaction': 0 } }), true);
});
