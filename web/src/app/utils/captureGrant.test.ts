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
    said.push(`begin ${grant} ${args.purpose}${'video' in args ? ' with video' : ''}`);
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

test('an entry ended before the shell answered is given back once it does', async () => {
  const { said, invoke, answer } = shell();
  const grant = captureGrant('scan', invoke);
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
  assert.deepEqual(said, ['begin 1 scan']);
  grant.end();
  await answer();
  assert.deepEqual(said, ['begin 1 scan', 'end 1']);
  grant.end();
  assert.deepEqual(said, ['begin 1 scan', 'end 1'], 'once');
});

test('what captures waits for the shell to hold its entry', async () => {
  const { invoke, answer } = shell();
  const grant = captureGrant('call', invoke);
  let ready = false;
  grant.ready.then(() => {
    ready = true;
  });
  await new Promise((resolve) => {
    setTimeout(resolve);
  });
  assert.equal(ready, false);
  await answer();
  assert.equal(ready, true);
  // A refusal (calls disabled) lets the frame load, to be refused capture.
  const refused = captureGrant('call', (() => Promise.reject(new Error('no'))) as Invoke);
  await refused.ready;
});

test('in a browser there is nothing to take', async () => {
  const grant = captureGrant('call', null);
  await grant.ready;
  grant.end();
});

test('a call frame takes one entry, with no camera of its own, and gives it back once', async () => {
  const { said, invoke, answer } = shell();
  const capture = callCapture(invoke);
  await answer();
  assert.deepEqual(said, ['begin 1 call']);
  // Hanging up gives it back before the frame goes; nothing takes it again.
  capture.hangUp();
  capture.onError();
  capture.dispose();
  await answer();
  assert.deepEqual(said, ['begin 1 call', 'end 1']);
  // The error page gives it back too.
  const failed = shell();
  const other = callCapture(failed.invoke);
  await failed.answer();
  other.onError();
  assert.deepEqual(failed.said, ['begin 1 call', 'end 1']);
  // The call view hangs up through it, the user's Hang Up and Element Call's.
  const embed = readFileSync(new URL('../plugins/call/CallEmbed.ts', import.meta.url), 'utf8');
  assert.match(embed, /public async hangup\(\) \{[^}]*?this\.capture\.hangUp\(\);/);
  assert.match(embed, /private onCallHangup\(\): void \{\s*this\.capture\.hangUp\(\);/);
});
