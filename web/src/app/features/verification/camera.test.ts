import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { CameraHold, CameraStream } from './camera';

function fakeStream(tracks = 2) {
  const stopped: boolean[] = Array.from({ length: tracks }, () => false);
  const stream: CameraStream = {
    getTracks: () =>
      stopped.map((_, index) => ({
        stop: () => {
          stopped[index] = true;
        },
      })) as unknown as MediaStreamTrack[],
  };
  return { stream, stopped: () => stopped.every(Boolean), anyStopped: () => stopped.some(Boolean) };
}

test('the camera is let go of when the scanner ends', () => {
  const hold = new CameraHold();
  const camera = fakeStream();
  assert.equal(hold.take(camera.stream), true);
  assert.equal(camera.anyStopped(), false);
  hold.end();
  assert.equal(hold.ended, true);
  assert.equal(camera.stopped(), true);
});

test('a camera that opens after the scanner ended is let go of at once', () => {
  const hold = new CameraHold();
  hold.end();
  const camera = fakeStream();
  assert.equal(hold.take(camera.stream), false);
  assert.equal(camera.stopped(), true);
});

test('the camera is let go of after a failure, and ending later is harmless', () => {
  const hold = new CameraHold();
  const camera = fakeStream();
  hold.take(camera.stream);
  hold.release();
  assert.equal(camera.stopped(), true);
  assert.equal(hold.ended, false);
  hold.end();
  hold.end();
  assert.equal(camera.stopped(), true);
});

test('a second stream takes the place of the first, which is let go of', () => {
  const hold = new CameraHold();
  const first = fakeStream();
  const second = fakeStream();
  hold.take(first.stream);
  hold.take(second.stream);
  assert.equal(first.stopped(), true);
  assert.equal(second.anyStopped(), false);
  hold.end();
  assert.equal(second.stopped(), true);
});

test('a reading step that throws lets go of the camera and reports why', () => {
  const hold = new CameraHold();
  const camera = fakeStream();
  hold.take(camera.stream);
  let read = 0;
  hold.step(
    () => {
      read += 1;
    },
    () => assert.fail('nothing fails')
  );
  assert.equal(read, 1);
  assert.equal(camera.anyStopped(), false);

  const failures: unknown[] = [];
  hold.step(
    () => {
      throw new Error('the frame could not be read');
    },
    (error) => failures.push(error)
  );
  assert.equal(camera.stopped(), true);
  assert.equal(failures.length, 1);

  // Nothing is read once the scanner ended.
  hold.end();
  hold.step(
    () => {
      read += 1;
    },
    () => assert.fail('nothing fails')
  );
  assert.equal(read, 1);
});

test('the shell s grant of the camera ends when the scan fails, not only when the scanner closes', () => {
  let ended = 0;
  const grant = {
    end: () => {
      ended += 1;
    },
  };
  const hold = new CameraHold(grant);
  const camera = fakeStream();
  hold.take(camera.stream);
  hold.step(
    () => {
      throw new Error('no frame');
    },
    () => undefined
  );
  assert.equal(camera.stopped(), true);
  assert.ok(ended >= 1, 'given back at the failure');
  const closed = new CameraHold(grant);
  ended = 0;
  closed.end();
  assert.ok(ended >= 1, 'and when the scanner closes');
  // The scanner hands its grant to the hold.
  const qr = readFileSync(new URL('./qr.tsx', import.meta.url), 'utf8');
  assert.match(qr, /new CameraHold\(grant, frame\)/);
});

test('the frame the camera was asked from goes when the camera is let go of', () => {
  const removed: string[] = [];
  const camera = fakeStream();
  const frame = {
    remove: () => {
      removed.push(camera.stopped() ? 'after the camera stopped' : 'with the camera on');
    },
  };
  const hold = new CameraHold(undefined, frame);
  hold.take(camera.stream);
  assert.deepEqual(removed, []);
  hold.end();
  assert.deepEqual(removed, ['after the camera stopped']);
  // And after a failure the scanner goes on to show.
  const failed: string[] = [];
  const later = new CameraHold(undefined, { remove: () => failed.push('removed') });
  later.step(
    () => {
      throw new Error('no frame');
    },
    () => undefined
  );
  assert.deepEqual(failed, ['removed']);
  const qr = readFileSync(new URL('./qr.tsx', import.meta.url), 'utf8');
  assert.match(qr, /frame\.contentWindow\?\.navigator\.mediaDevices/);
});
