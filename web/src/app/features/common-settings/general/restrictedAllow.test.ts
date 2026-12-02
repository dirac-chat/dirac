import assert from 'node:assert/strict';
import test from 'node:test';
import { restrictedAllow } from './restrictedAllow';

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
