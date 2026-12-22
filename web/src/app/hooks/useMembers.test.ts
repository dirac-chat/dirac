import test from 'node:test';
import assert from 'node:assert/strict';
import { senderNameOf } from './useMembers';
import { Member } from '../../backend/protocol.gen';

const ANN = '@ann:example.org';
const profile = { userId: ANN, displayName: 'Ann' };
const member = (membership: Member['membership'], displayName?: string) =>
  ({ userId: ANN, membership, displayName } as Member);

test('a sender goes by the name they have now, and by the last one after leaving', () => {
  assert.equal(senderNameOf(member('joined', 'Anna'), profile, ANN), 'Anna');
  assert.equal(senderNameOf(member('joined'), profile, ANN), 'ann');
  assert.equal(senderNameOf(member('left'), profile, ANN), 'Ann');
  assert.equal(senderNameOf(member('left', 'Anna'), undefined, ANN), 'Anna');
  assert.equal(senderNameOf(undefined, profile, ANN), 'Ann');
  assert.equal(senderNameOf(undefined, undefined, ANN), 'ann');
});
