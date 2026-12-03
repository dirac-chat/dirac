import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { callCapture, captureGrant, Invoke } from './captureGrant';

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

test('a call gives capture back at once when hung up, and takes it again only on a Reconnect', async () => {
  const { said, invoke, answer } = shell();
  const capture = callCapture(false, invoke);
  await answer();
  assert.deepEqual(said, ['begin 1 call']);
  // The error page gives it back; a Reconnect takes it again.
  capture.onError(true);
  capture.onError(false);
  await answer();
  assert.deepEqual(said, ['begin 1 call', 'end 1', 'begin 2 call']);
  // Hanging up gives it back before the call is torn down, and nothing,
  // not an error page going away, takes it again.
  capture.hangUp();
  assert.deepEqual(said.slice(-1), ['end 2']);
  capture.onError(true);
  capture.onError(false);
  await capture.setVideo(true);
  capture.dispose();
  await answer();
  assert.deepEqual(said, ['begin 1 call', 'end 1', 'begin 2 call', 'end 2']);
  // The call view hangs up through it, the user's Hang Up and Element Call's.
  const embed = readFileSync(new URL('../plugins/call/CallEmbed.ts', import.meta.url), 'utf8');
  assert.match(embed, /public async hangup\(\) \{[^}]*?this\.capture\.hangUp\(\);/);
  assert.match(embed, /private onCallHangup\(\): void \{\s*this\.capture\.hangUp\(\);/);
});
