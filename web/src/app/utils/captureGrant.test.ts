import test from 'node:test';
import assert from 'node:assert/strict';
import {
  callCapture,
  captureGrant,
  Invoke,
  keepLateScreensOut,
  offersScreenSharing,
  requestAndroidCapture,
} from './captureGrant';

/** A stand-in shell that answers `capture_begin` when told to. */
const shell = (screen?: boolean) => {
  const said: string[] = [];
  let next = 0;
  const waiting: Array<() => void> = [];
  const invoke = ((command: string, args: Record<string, unknown>): Promise<unknown> => {
    if (command === 'capture_end' || command === 'capture_loaded') {
      said.push(`${command === 'capture_end' ? 'end' : 'loaded'} ${args.grant}`);
      return Promise.resolve(undefined);
    }
    next += 1;
    const grant = next;
    said.push(`begin ${grant} ${args.purpose}${'video' in args ? ' with video' : ''}`);
    return new Promise((resolve) => {
      waiting.push(() => resolve(screen === undefined ? grant : { grant, screen }));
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
});

test("the shell's word on the screen comes with the entry, and a frame's load is told once", async () => {
  // The macOS app says whether the call's frame may capture the screen.
  const mac = shell(true);
  const capture = callCapture(mac.invoke);
  assert.equal(capture.screen, undefined, 'not known before the shell answers');
  // Loaded before the answer came: told once it does.
  capture.loaded();
  await mac.answer();
  await capture.ready;
  assert.equal(capture.screen, true);
  capture.loaded();
  assert.equal(capture.ended, false);
  capture.hangUp();
  assert.equal(capture.ended, true);
  capture.loaded();
  assert.deepEqual(mac.said, ['begin 1 call', 'loaded 1', 'end 1']);
  // A shell that cannot keep it to the call: no screen.
  const closed = shell(false);
  const refused = callCapture(closed.invoke);
  await closed.answer();
  assert.equal(refused.screen, false);
  // Elsewhere the shell answers with the number alone: the engine decides.
  const linux = shell();
  const other = callCapture(linux.invoke);
  await linux.answer();
  assert.equal(other.screen, undefined);
  // In a browser there is no shell.
  const browser = callCapture(null);
  await browser.ready;
  assert.equal(browser.screen, undefined);
  browser.loaded();
});

test('Share is offered as the shell says where it decides, else where the engine can', () => {
  // macOS app: the page itself has no getDisplayMedia; the shell decides.
  assert.equal(offersScreenSharing(false, true), true);
  assert.equal(offersScreenSharing(true, false), false);
  assert.equal(offersScreenSharing(false, false), false);
  // Linux, Windows, Android and browsers: the engine, as before.
  assert.equal(offersScreenSharing(true, undefined), true);
  assert.equal(offersScreenSharing(false, undefined), false);
});

test('a screen picked after the call ended is stopped and refused', async () => {
  const stopped: string[] = [];
  const track = (kind: string) => ({ kind, stop: () => stopped.push(kind) });
  let answers = 0;
  const mediaDevices = {
    getDisplayMedia(this: unknown) {
      assert.equal(this, mediaDevices, 'called on its own object');
      answers += 1;
      return Promise.resolve({
        getTracks: () => [track('video'), track('audio')],
      } as unknown as MediaStream);
    },
  };
  let ended = false;
  keepLateScreensOut(mediaDevices, () => ended);
  // During the call: the stream goes to the call.
  const stream = await mediaDevices.getDisplayMedia();
  assert.equal(stream.getTracks().length, 2);
  assert.deepEqual(stopped, []);
  // The picker answers after the hang-up: nothing reaches the call.
  ended = true;
  await assert.rejects(mediaDevices.getDisplayMedia(), { name: 'NotAllowedError' });
  assert.deepEqual(stopped, ['video', 'audio']);
  assert.equal(answers, 2);
  // A frame without getDisplayMedia is left alone.
  keepLateScreensOut(undefined, () => true);
  keepLateScreensOut({} as MediaDevices, () => true);
});

test('a picker that answers after its call ended gives that call nothing, and the next call its own', async () => {
  const stopped: string[] = [];
  const pending: Array<(stream: MediaStream) => void> = [];
  const stream = (name: string) =>
    ({ getTracks: () => [{ kind: name, stop: () => stopped.push(name) }] }) as unknown as MediaStream;
  // Each call's frame has its own MediaDevices; both pickers are still open.
  const frame = () => ({
    getDisplayMedia: () =>
      new Promise<MediaStream>((resolve) => {
        pending.push(resolve);
      }),
  });
  const first = frame();
  let firstEnded = false;
  keepLateScreensOut(first, () => firstEnded);
  const asked = first.getDisplayMedia();
  // Hang Up while the picker is open, then the next call starts and asks.
  firstEnded = true;
  const second = frame();
  keepLateScreensOut(second, () => false);
  const next = second.getDisplayMedia();
  pending[0](stream('old'));
  pending[1](stream('new'));
  await assert.rejects(asked, { name: 'NotAllowedError' });
  assert.equal((await next).getTracks()[0].kind, 'new');
  assert.deepEqual(stopped, ['old']);
});

/** The activity's bridge, which answers each request with the devices `given`. */
const withBridge = async (given: string, act: (asked: string[]) => Promise<void>) => {
  const asked: string[] = [];
  const listeners = new Set<(event: MessageEvent<string>) => void>();
  const bridge = {
    addEventListener: (_: string, listener: (event: MessageEvent<string>) => void) =>
      listeners.add(listener),
    removeEventListener: (_: string, listener: (event: MessageEvent<string>) => void) =>
      listeners.delete(listener),
    postMessage: (message: string) => {
      const [id, media] = message.split(':');
      asked.push(media);
      queueMicrotask(() =>
        [...listeners].forEach((listener) =>
          listener({ data: `${id}:${given}` } as MessageEvent<string>)
        )
      );
    },
  };
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: { __diracCapturePermissions: bridge },
  });
  try {
    await act(asked);
    assert.equal(listeners.size, 0, 'nothing left listening');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'window', previous);
    else delete (globalThis as { window?: unknown }).window;
  }
};

test('Android answers for each device', async () => {
  const { signal } = new AbortController();
  const cases: [string, boolean, boolean][] = [
    ['audio,video', true, true],
    ['audio', true, false],
    ['video', false, true],
    ['', false, false],
  ];
  // eslint-disable-next-line no-restricted-syntax
  for (const [given, audio, video] of cases) {
    // eslint-disable-next-line no-await-in-loop
    await withBridge(given, async (asked) => {
      assert.deepEqual(await requestAndroidCapture(true, true, signal), { audio, video }, given);
      assert.deepEqual(asked, ['both']);
    });
  }
});

test('Android is not asked for nothing, and a call that is over gets nothing', async () => {
  await withBridge('audio,video', async (asked) => {
    const { signal } = new AbortController();
    assert.deepEqual(await requestAndroidCapture(false, false, signal), {
      audio: false,
      video: false,
    });
    const over = AbortSignal.abort();
    assert.deepEqual(await requestAndroidCapture(true, true, over), { audio: false, video: false });
    assert.deepEqual(asked, []);
  });
});
