import test from 'node:test';
import assert from 'node:assert/strict';
import { captureGrant, Invoke } from './captureGrant';

/** A stand-in shell that answers `capture_begin` when told to. */
const shell = () => {
  const said: string[] = [];
  let next = 0;
  const waiting: Array<() => void> = [];
  const invoke = ((command: string, args: Record<string, unknown>): Promise<unknown> => {
    if (command === 'capture_end') {
      said.push(`end ${args.grant}`);
      return Promise.resolve(undefined);
    }
    next += 1;
    const grant = next;
    said.push(`begin ${grant} ${args.purpose}${args.video ? ' video' : ''}`);
    return new Promise((resolve) => {
      waiting.push(() => resolve(grant));
    });
  }) as Invoke;
  const settle = () =>
    new Promise((resolve) => {
      setTimeout(resolve);
    });
  const answer = async () => {
    await settle();
    waiting.splice(0).forEach((resolve) => resolve());
    await settle();
  };
  return { said, invoke, answer };
};

test('a grant ended before the shell answered is given back once it does', async () => {
  const { said, invoke, answer } = shell();
  const grant = captureGrant('scan', false, invoke);
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
  assert.deepEqual(said, ['begin 1 scan']);
  grant.end();
  await answer();
  assert.deepEqual(said, ['begin 1 scan', 'end 1']);
  grant.end();
  assert.deepEqual(said, ['begin 1 scan', 'end 1'], 'once');
  // Ended before it was asked for: nothing is taken.
  const early = shell();
  captureGrant('scan', false, early.invoke).end();
  await early.answer();
  assert.deepEqual(early.said, []);
});

test('a voice call takes the camera only when asked, and ends with the newest grant', async () => {
  const { said, invoke, answer } = shell();
  const grant = captureGrant('call', false, invoke);
  await answer();
  const camera = grant.setVideo(true);
  await answer();
  await camera;
  assert.deepEqual(said, ['begin 1 call', 'begin 2 call video']);
  await grant.setVideo(true);
  assert.equal(said.length, 2, 'nothing new to take');
  grant.end();
  assert.equal(said[said.length - 1], 'end 2');
  await grant.setVideo(false);
  assert.equal(said.length, 3, 'nothing after the end');
});

test('in a browser there is nothing to take', async () => {
  const grant = captureGrant('call', true, null);
  await grant.ready;
  await grant.setVideo(false);
  grant.end();
});
