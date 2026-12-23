import assert from 'node:assert/strict';
import test from 'node:test';
import type { RoomSummary } from '../../../backend/protocol.gen';
import { roomSummary, textBody } from '../../../../tests/support/fixtures';
import { addressIn, canLookUp, findPeople, knownPeople, peopleInAnswer } from './people';

const ME = '@mika:harbor.example';
let count = 0;
const room = (fields: Partial<RoomSummary>): RoomSummary => {
  count += 1;
  return roomSummary({ roomId: `!${count}:harbor.example`, name: `Room ${count}`, ...fields });
};
const chat = (name: string, recencyTs: number, fields: Partial<RoomSummary> = {}) => {
  const userId = `@${name.toLowerCase()}:harbor.example`;
  return room({
    isDirect: true,
    directTargets: [userId],
    dmPartner: userId,
    heroes: [{ userId, displayName: name, avatarUrl: `mxc://harbor.example/${name}` }],
    recencyTs,
    ...fields,
  });
};
const said = (sender: string, ts: number): Partial<RoomSummary> => ({
  recencyTs: ts,
  latest: { sender, ts, body: textBody('hello'), local: false, failed: false },
});
const names = (people: { name: string }[]) => people.map(({ name }) => name);

test('people come from the rooms alone: chats, then who wrote last, then who is named', () => {
  const rooms = [
    room({
      ...said('@rho:sky.example', 90),
      heroes: [
        { userId: '@piet:harbor.example', displayName: 'Piet' },
        { userId: '@rho:sky.example', displayName: 'Rho' },
      ],
    }),
    room(said('@ada:harbor.example', 95)),
    chat('Iris', 10),
    chat('Finn', 20),
  ];
  assert.deepEqual(names(knownPeople(rooms, ME)), ['Finn', 'Iris', 'ada', 'Rho', 'Piet']);
  assert.deepEqual(knownPeople(rooms, ME)[0], {
    userId: '@finn:harbor.example',
    name: 'Finn',
    picture: 'mxc://harbor.example/Finn',
  });
});

test('oneself, those blocked, spaces and rooms one is not in name nobody', () => {
  const rooms = [
    room(said(ME, 5)),
    chat('Finn', 4),
    chat('Iris', 3),
    chat('Nova', 2, { membership: 'invited' }),
    room({ isSpace: true, heroes: [{ userId: '@owl:harbor.example' }] }),
  ];
  assert.deepEqual(names(knownPeople(rooms, ME, ['@iris:harbor.example'])), ['Finn']);
});

test('typed words are looked for in names and addresses, what begins with them first', () => {
  const people = [
    { userId: '@brad:harbor.example', name: 'Brad' },
    { userId: '@x1:harbor.example', name: 'Ada Brook' },
    { userId: '@adam:sky.example', name: 'Someone' },
  ];
  assert.deepEqual(names(findPeople(people, 'AD')), ['Ada Brook', 'Someone', 'Brad']);
  assert.deepEqual(names(findPeople(people, '@ad')), ['Ada Brook', 'Someone', 'Brad']);
  assert.deepEqual(names(findPeople(people, 'sky.ex')), ['Someone']);
  assert.deepEqual(findPeople(people, 'zebra'), []);
  assert.equal(findPeople(people, '  ').length, 3);
});

test('a whole address, or a link to a person, names them', () => {
  const sam = '@sam:maple.example';
  assert.equal(addressIn(` ${sam} `), sam);
  assert.equal(addressIn(`https://matrix.to/#/${sam}`), sam);
  assert.equal(addressIn('https://matrix.to/#/%40sam%3Amaple.example?via=x.example'), sam);
  assert.equal(addressIn('@sam:maple.example:8448'), '@sam:maple.example:8448');
  ['sam', '@sam', '@sam:', '#sam:maple.example', 'https://matrix.to/#/#sam:maple.example', '@a:-']
    .concat('https://matrix.to/#/%E0%A4%A')
    .forEach((typed) => assert.equal(addressIn(typed), undefined, typed));
});

test('the server is offered from two letters on, and never for an address or a link', () => {
  assert.deepEqual(['a', '@a', ' ', 'ad', '@ad'].map(canLookUp), [false, false, false, true, true]);
  assert.equal(canLookUp('@sam:maple.example'), false);
  assert.equal(canLookUp('https://matrix.to/#/#room:maple.example'), false);
});

test('of the answer only people are taken, each once', () => {
  const answer = {
    limited: false,
    results: [
      { user_id: '@adam:harbor.example', display_name: 'Adam', avatar_url: null },
      { user_id: '@adam:harbor.example' },
      { user_id: 7 },
      null,
      { user_id: '@nn:harbor.example', display_name: '' },
    ],
  };
  assert.deepEqual(names(peopleInAnswer(answer)), ['Adam', 'nn']);
  assert.deepEqual(peopleInAnswer(null), []);
  assert.deepEqual(peopleInAnswer({ results: 'x' }), []);
});
