import { test, TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { BackendError } from '../../../backend/client';
import { coverProbes, FAILED_READ_MS, rowEndInView, SeenReads, withRead } from './timelineRead';

test('a row is seen once its end is in the view', () => {
  const row = { left: 0, right: 400, top: 200, bottom: 300 };
  assert.equal(rowEndInView(row, 0, 300), true);
  assert.equal(rowEndInView(row, 250, 600), true);
  // Its top shows at the bottom of the view, the rest is below.
  assert.equal(rowEndInView(row, 0, 210), false);
  assert.equal(rowEndInView(row, 0, 290), false);
  // Within two pixels, for fractional layouts.
  assert.equal(rowEndInView(row, 0, 298.5), true);
  // Scrolled past.
  assert.equal(rowEndInView(row, 300, 600), false);
  assert.equal(rowEndInView({ left: 0, right: 0, top: 10, bottom: 10 }, 0, 100), false);
});

test('a row is probed across its visible part', () => {
  const view = { left: 100, right: 500, top: 0, bottom: 400 };
  assert.deepEqual(coverProbes({ left: 100, right: 500, top: 300, bottom: 500 }, view), [
    { x: 160, y: 350 },
    { x: 300, y: 350 },
    { x: 440, y: 350 },
  ]);
  assert.deepEqual(coverProbes({ left: 100, right: 500, top: 400, bottom: 500 }, view), []);
});

const failed = (status?: number, errcode = 'M_FORBIDDEN') =>
  new BackendError(
    status
      ? { code: 'matrix', message: 'refused', matrix: { status, errcode } }
      : { code: 'network', message: 'lost' }
  );

/** Reads whose answers the test gives, with its own clock. */
const reads = (t: TestContext) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  t.mock.method(console, 'error', () => {});
  const sent: string[] = [];
  const agos: number[] = [];
  const done: string[] = [];
  let answer: { resolve: (value?: unknown) => void; reject: (error: Error) => void } | undefined;
  const queue = new SeenReads(
    (read) => {
      sent.push(read.eventId);
      agos.push(withRead({}, read).seenAgo);
      return new Promise((resolve, reject) => {
        answer = { resolve, reject };
      });
    },
    ({ eventId }) => done.push(eventId)
  );
  const settle = async (error?: Error) => {
    if (error) answer?.reject(error);
    else answer?.resolve();
    await new Promise(setImmediate);
  };
  return {
    queue,
    sent,
    agos,
    done,
    see: (eventId: string) => queue.see({ eventId, offered: false }),
    settle,
    wait: (ms: number) => t.mock.timers.tick(ms),
  };
};

test('a message seen while a read is on its way is read next', async (t) => {
  const { see, settle, sent, done } = reads(t);
  see('$one');
  see('$one');
  see('$two');
  see('$three');
  assert.deepEqual(sent, ['$one']);
  await settle();
  assert.deepEqual(sent, ['$one', '$three']);
  await settle();
  assert.deepEqual(done, ['$one', '$three']);
});

test('a read that failed waits its pause, whatever is seen meanwhile', async (t) => {
  const { see, settle, wait, sent, done } = reads(t);
  see('$one');
  await settle(failed(502, 'M_UNKNOWN'));
  see('$one');
  see('$two');
  see('$three');
  wait(FAILED_READ_MS - 1);
  assert.deepEqual(sent, ['$one'], 'sent before the pause was over');
  wait(1);
  assert.deepEqual(sent, ['$one', '$three']);
  // The next pause is longer.
  await settle(failed());
  wait(FAILED_READ_MS);
  assert.equal(sent.length, 2);
  wait(FAILED_READ_MS);
  assert.equal(sent.length, 3);
  await settle();
  assert.deepEqual(done, ['$three']);
});

test('a read the homeserver refuses is not sent again', async (t) => {
  const { see, settle, wait, sent, done } = reads(t);
  see('$one');
  await settle(failed(403));
  see('$one');
  wait(600_000);
  assert.deepEqual(sent, ['$one']);
  // The next message is tried, once too.
  see('$two');
  see('$three');
  await settle(failed(403));
  assert.deepEqual(sent, ['$one', '$two', '$three']);
  await settle(failed(403));
  wait(600_000);
  see('$three');
  assert.equal(sent.length, 3);
  assert.deepEqual(done, []);
});

test('a limited or unanswered read is tried again', async (t) => {
  const { see, settle, wait, sent } = reads(t);
  see('$one');
  await settle(failed(429, 'M_LIMIT_EXCEEDED'));
  wait(30_000);
  await settle(failed(408, 'M_UNKNOWN'));
  wait(30_000);
  await settle(failed());
  wait(30_000);
  assert.equal(sent.length, 4);
});

test('a read that fails after the view went is given up', async (t) => {
  const { queue, see, settle, wait, sent } = reads(t);
  see('$one');
  see('$two');
  queue.setOpen(false);
  await settle();
  // Seen, so read.
  assert.deepEqual(sent, ['$one', '$two']);
  await settle(failed());
  wait(600_000);
  assert.equal(sent.length, 2);
});

test('a message seen before the view went is read once, though the read before it failed', async (t) => {
  const { queue, see, settle, wait, sent } = reads(t);
  see('$one');
  see('$two');
  queue.setOpen(false);
  await settle(failed());
  wait(FAILED_READ_MS - 1);
  assert.deepEqual(sent, ['$one'], 'sent before the pause was over');
  wait(1);
  assert.deepEqual(sent, ['$one', '$two']);
  await settle(failed());
  wait(600_000);
  assert.equal(sent.length, 2);
});

test('a read whose pause outlasts the view is sent once', async (t) => {
  const { queue, see, settle, wait, sent } = reads(t);
  see('$one');
  await settle(failed());
  queue.setOpen(false);
  wait(FAILED_READ_MS);
  assert.deepEqual(sent, ['$one', '$one']);
  await settle(failed());
  wait(600_000);
  assert.equal(sent.length, 2);
});

test('the newest message seen during a pause is read after the view went', async (t) => {
  const { queue, see, settle, wait, sent } = reads(t);
  see('$one');
  await settle(failed());
  see('$two');
  queue.setOpen(false);
  // The user's own message, read on the way out.
  see('$own');
  wait(FAILED_READ_MS);
  assert.deepEqual(sent, ['$one', '$own']);
});

test('a message seen before the view went is read, though the one before is refused', async (t) => {
  const { queue, see, settle, sent } = reads(t);
  see('$one');
  see('$two');
  queue.setOpen(false);
  await settle(failed(403));
  assert.deepEqual(sent, ['$one', '$two']);
});

test('a read that goes out late says how long ago its message was seen', async (t) => {
  const { queue, see, settle, wait, sent, agos } = reads(t);
  see('$one');
  await settle(failed());
  queue.setOpen(false);
  wait(FAILED_READ_MS);
  // The same read again: seen when it was first asked for.
  assert.deepEqual(sent, ['$one', '$one']);
  assert.deepEqual(agos, [0, FAILED_READ_MS]);
});

test('a message seen while another read was on its way was seen then', async (t) => {
  const { queue, see, settle, wait, sent, agos } = reads(t);
  see('$one');
  wait(200);
  see('$two');
  queue.setOpen(false);
  wait(300);
  await settle();
  assert.deepEqual(sent, ['$one', '$two']);
  assert.deepEqual(agos, [0, 300]);
});
