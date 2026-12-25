import test from 'node:test';
import assert from 'node:assert/strict';
import { FrameJoins } from './FrameJoins';

type Step = 'join' | 'left' | 'fail' | 'hang up';

/** What every join of one frame means after what came before it, and whether it is in the call. */
const played = (...steps: Step[]) => {
  const frame = new FrameJoins();
  const meanings = steps.flatMap((step) => {
    if (step === 'join') return [frame.join()];
    if (step === 'left') frame.left();
    if (step === 'fail') frame.failed = true;
    if (step === 'hang up') frame.hungUp = true;
    return [];
  });
  return { meanings, joined: frame.joined };
};

test('a frame joins the call once, and is in it until it leaves', () => {
  assert.deepEqual(played(), { meanings: [], joined: false });
  assert.deepEqual(played('join'), { meanings: ['join'], joined: true });
  assert.deepEqual(played('join', 'left'), { meanings: ['join'], joined: false });
});

test('any other join asks for a new frame, and this one is not in the call by it', () => {
  // Reconnect is there at once, before the app has heard that the frame failed.
  assert.deepEqual(played('join', 'left', 'join'), {
    meanings: ['join', 'reconnect'],
    joined: false,
  });
  assert.deepEqual(played('join', 'left', 'fail', 'join').meanings, ['join', 'reconnect']);
  assert.deepEqual(played('fail', 'join'), { meanings: ['reconnect'], joined: false });
});

test('after End no join brings the call back', () => {
  assert.deepEqual(played('hang up', 'join'), { meanings: ['ignore'], joined: false });
  assert.deepEqual(played('join', 'hang up', 'left', 'join'), {
    meanings: ['join', 'ignore'],
    joined: false,
  });
  assert.deepEqual(played('join', 'left', 'fail', 'hang up', 'join').meanings, ['join', 'ignore']);
});
