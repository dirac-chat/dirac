import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RoomOfAddress, roomOfAddress } from './roomOfAddress';

const POND = '!pond:example.org';
const CLUB = '#club:example.org';

const room = (roomIdOrAlias: string, via?: string[], eventId?: string): RoomOfAddress => ({
  roomIdOrAlias,
  via,
  eventId,
});

const LEADS: [typed: string, to: RoomOfAddress][] = [
  [` ${POND}  `, { roomIdOrAlias: POND }],
  [CLUB, { roomIdOrAlias: CLUB }],
  [`https://matrix.to/#/${CLUB}`, room(CLUB)],
  [`http://matrix.to/#/${encodeURIComponent(CLUB)}`, room(CLUB)],
  [
    `https://matrix.to/#/${POND}?via=one.example&via=two.example`,
    room(POND, ['one.example', 'two.example']),
  ],
  [`https://matrix.to/#/${POND}/$drop?via=one.example`, room(POND, ['one.example'], '$drop')],
  ['matrix:r/club:example.org', room(CLUB)],
  [
    'MATRIX:roomid/pond:example.org?via=one.example&via=two.example',
    room(POND, ['one.example', 'two.example']),
  ],
  ['matrix:roomid/pond:example.org/e/drop?via=one.example', room(POND, ['one.example'], '$drop')],
  ['matrix:r/club:example.org?action=join', room(CLUB)],
];
LEADS.forEach(([typed, to]) => {
  test(`it leads to a room: ${typed}`, () => assert.deepEqual(roomOfAddress(typed), to));
});

test('what names no room leads nowhere', () => {
  [
    '',
    '   ',
    '!',
    'ponds',
    '#ponds',
    '@ada:example.org',
    'https://ponds.example/',
    'https://matrix.to/#/@ada:example.org',
    'matrix:u/ada:example.org',
    'matrix:',
    'matrix:nonsense/ada:example.org',
  ].forEach((typed) => assert.equal(roomOfAddress(typed), undefined, typed));
});
