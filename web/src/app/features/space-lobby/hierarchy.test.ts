import assert from 'node:assert/strict';
import test from 'node:test';
import { HierarchyRoom, lobbySections } from './hierarchy';

const VIA = { via: ['example.org'] };
const child = (id: string, content: object = VIA, ts = 0) => ({
  state_key: id,
  origin_server_ts: ts,
  content,
});

const describe = (rooms: HierarchyRoom[]) =>
  lobbySections('!guild', rooms).map((section) => [
    section.name,
    section.children.map(({ room }) => room.room_id),
  ]);

test('a space lists its rooms, and the spaces below it list theirs', () => {
  const rooms: HierarchyRoom[] = [
    {
      room_id: '!guild',
      name: 'Guild',
      room_type: 'm.space',
      children_state: [child('!hall', VIA, 1), child('!craft', VIA, 2)],
    },
    { room_id: '!hall', name: 'Hall' },
    {
      room_id: '!craft',
      name: 'Crafts',
      room_type: 'm.space',
      children_state: [child('!forge')],
    },
    { room_id: '!forge', name: 'Forge' },
  ];
  assert.deepEqual(describe(rooms), [
    ['Guild', ['!hall', '!craft']],
    ['Crafts', ['!forge']],
  ]);
});

test('children come in the order the space gives them', () => {
  const rooms: HierarchyRoom[] = [
    {
      room_id: '!guild',
      name: 'Guild',
      children_state: [
        child('!late', VIA, 30),
        child('!second', { ...VIA, order: 'b' }, 20),
        child('!early', VIA, 10),
        child('!first', { ...VIA, order: 'a' }, 40),
      ],
    },
    { room_id: '!late' },
    { room_id: '!second' },
    { room_id: '!early' },
    { room_id: '!first' },
  ];
  assert.deepEqual(describe(rooms), [['Guild', ['!first', '!second', '!early', '!late']]]);
});

test('what is no longer listed, or cannot be seen, is left out', () => {
  const rooms: HierarchyRoom[] = [
    {
      room_id: '!guild',
      name: 'Guild',
      children_state: [child('!removed', {}), child('!hidden'), child('!open')],
    },
    { room_id: '!removed', name: 'Removed' },
    { room_id: '!open', name: 'Open' },
  ];
  assert.deepEqual(describe(rooms), [['Guild', ['!open']]]);
});

test('spaces that list each other do not go round in circles', () => {
  const rooms: HierarchyRoom[] = [
    { room_id: '!guild', name: 'Guild', room_type: 'm.space', children_state: [child('!wing')] },
    { room_id: '!wing', name: 'Wing', room_type: 'm.space', children_state: [child('!guild')] },
  ];
  assert.deepEqual(describe(rooms), [
    ['Guild', ['!wing']],
    ['Wing', ['!guild']],
  ]);
});
