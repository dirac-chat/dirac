import test from 'node:test';
import assert from 'node:assert/strict';
import { CallControl } from './CallControl';
import { CallControlState } from './CallControlState';
import type { ElementMediaStateDetail, ElementMediaStatePayload } from './types';

const globals = globalThis as unknown as Record<string, unknown>;
// CallControl only creates its MutationObserver in node; it never observes anything here.
globals.MutationObserver ??= function FakeMutationObserver() {
  return { disconnect: () => undefined, observe: () => undefined };
};

const setup = (microphone: boolean, video: boolean) => {
  const sent: ElementMediaStatePayload[] = [];
  const call = {
    send: async (_action: string, data: Record<string, unknown>) => {
      sent.push(data as ElementMediaStatePayload);
      return {};
    },
  };
  // Just enough of EC's document for the shortcut listeners.
  const doc = Object.assign(new EventTarget(), {
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const iframe = { contentDocument: doc } as unknown as HTMLIFrameElement;
  const control = new CallControl(new CallControlState(microphone, video, true), call, iframe);
  control.startObserving();

  const report = (audio: boolean, videoEnabled: boolean) =>
    control.onMediaState({
      detail: { data: { audio_enabled: audio, video_enabled: videoEnabled } },
    } as CustomEvent<ElementMediaStateDetail>);
  const press = (key: string, type = 'keydown') =>
    doc.dispatchEvent(Object.assign(new Event(type), { key }));
  const shown = () => [control.microphone, control.video];
  return { control, sent, report, press, shown };
};

test('EC resetting devices to on at start is reverted', () => {
  const { sent, report, shown } = setup(false, false);

  // Once devices appear EC falls back to its default: on.
  report(true, true);
  assert.deepEqual(sent, [{ audio_enabled: false, video_enabled: false }]);
  assert.deepEqual(shown(), [false, false]);

  // EC complies; nothing more to do.
  report(false, false);
  assert.equal(sent.length, 1);
});

test('turning the mic on with the m shortcut is adopted', () => {
  const { sent, report, press, shown } = setup(false, false);
  report(false, false);

  press('m');
  report(true, false);
  assert.deepEqual(shown(), [true, false]);
  assert.deepEqual(sent, []);
});

test('push-to-talk switches the mic on and off', () => {
  const { sent, report, press, shown } = setup(false, true);
  report(false, true);

  press(' ');
  report(true, true);
  assert.deepEqual(shown(), [true, true]);
  press(' ', 'keyup');
  report(false, true);
  assert.deepEqual(shown(), [false, true]);

  // Later presses still work, and none of this was reverted.
  press(' ');
  report(true, true);
  assert.deepEqual(shown(), [true, true]);
  assert.deepEqual(sent, []);
});

test('reverting the mic does not switch back on a camera the user turned off in EC', () => {
  const { sent, report, press, shown } = setup(false, true);
  report(false, true);

  press('v');
  report(false, false);
  assert.deepEqual(shown(), [false, false]);

  // EC resets the mic to on by itself: only the mic is switched back off.
  report(true, false);
  assert.deepEqual(sent, [{ audio_enabled: false }]);
  assert.deepEqual(shown(), [false, false]);
});

test('unplugging and replugging devices', () => {
  const { sent, report, shown } = setup(false, true);
  report(false, true);

  // The camera goes away: shown off, but still wanted.
  report(false, false);
  assert.deepEqual(shown(), [false, false]);
  // It comes back and EC resets it to on, which is what the user wants.
  report(false, true);
  assert.deepEqual(shown(), [false, true]);
  assert.deepEqual(sent, []);

  // The (muted) mic comes back and EC resets it to on: switched back off.
  report(true, true);
  assert.deepEqual(sent, [{ audio_enabled: false }]);
  assert.deepEqual(shown(), [false, true]);
});

test('host toggles only name their own device', async () => {
  const { control, sent, report, shown } = setup(true, false);
  report(true, false);

  await control.toggleVideo();
  assert.deepEqual(sent, [{ video_enabled: true }]);
  report(true, true);
  assert.deepEqual(shown(), [true, true]);
  assert.equal(sent.length, 1);
});

test('the camera is given to the call before EC turns it on, and taken back after it is off', async () => {
  const said: string[] = [];
  const call = {
    send: async (_action: string, data: Record<string, unknown>) => {
      said.push(`ec video ${String(data.video_enabled)}`);
      return {};
    },
  };
  const doc = Object.assign(new EventTarget(), {
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const iframe = { contentDocument: doc } as unknown as HTMLIFrameElement;
  const control = new CallControl(
    new CallControlState(true, false, true),
    call,
    iframe,
    async (on) => {
      said.push(`camera ${on}`);
    }
  );
  await control.toggleVideo();
  assert.deepEqual(said, ['camera true', 'ec video true']);
  control.onMediaState({
    detail: { data: { audio_enabled: true, video_enabled: true } },
  } as CustomEvent<ElementMediaStateDetail>);
  await control.toggleVideo();
  assert.deepEqual(said, ['camera true', 'ec video true', 'ec video false', 'camera false']);
});

test('the camera is taken back when turning it off gets no answer from EC', async () => {
  const said: string[] = [];
  let answer = true;
  const call = {
    send: async (_action: string, data: Record<string, unknown>) => {
      said.push(`ec video ${String(data.video_enabled)}`);
      if (!answer) throw new Error('timed out');
      return {};
    },
  };
  const doc = Object.assign(new EventTarget(), {
    querySelector: () => null,
    querySelectorAll: () => [],
  });
  const iframe = { contentDocument: doc } as unknown as HTMLIFrameElement;
  const control = new CallControl(
    new CallControlState(true, false, true),
    call,
    iframe,
    async (on) => {
      said.push(`camera ${on}`);
    }
  );
  await control.toggleVideo();
  control.onMediaState({
    detail: { data: { audio_enabled: true, video_enabled: true } },
  } as CustomEvent<ElementMediaStateDetail>);
  answer = false;
  await control.toggleVideo().catch(() => undefined);
  assert.deepEqual(said.slice(-2), ['ec video false', 'camera false']);
});
