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

test('a new frame starts with a device on only if the user still wants it on', async () => {
  const { control, report } = setup(true, true);
  report(true, true);
  assert.deepEqual(control.mediaChoices(), { microphone: true, video: true, sound: true });

  // Switched off, with no word from EC any more: off all the same.
  await control.toggleMicrophone();
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: true, sound: true });

  // EC lost the camera by itself: it does not come back on in the new frame.
  report(false, false);
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: false, sound: true });
});

test('a key makes a device come on only for a while', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { sent, report, press, shown } = setup(false, false);
  report(false, false);

  // Nothing came of the key: there is no microphone. One that is plugged in
  // long after it, and that EC turns on, is not what the user asked for.
  press('m');
  t.mock.timers.tick(60_000);
  report(true, false);
  assert.deepEqual(sent, [{ audio_enabled: false }]);
  assert.deepEqual(shown(), [false, false]);
});

test('a frame that never had a device on passes on what the user chose', async () => {
  // EC says both are off before it has found any.
  const { control, report } = setup(true, false);
  report(false, false);
  assert.deepEqual(control.mediaChoices(), { microphone: true, video: false, sound: true });
  control.toggleSound();
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: false, sound: false });
});

test('who follows a call hears of every change once', () => {
  const { control, report, press } = setup(true, false);
  let heard = 0;
  const stop = control.subscribe(() => {
    heard += 1;
  });
  report(true, false);
  assert.equal(heard, 0, 'nothing changed');
  const before = control.getSnapshot();
  press('v');
  report(true, true);
  assert.equal(heard, 1);
  assert.notEqual(control.getSnapshot(), before);
  stop();
  report(false, true);
  assert.equal(heard, 1);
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

test('the sound comes back with a press of the user, never with a late report', async () => {
  const { control, sent, report, shown } = setup(true, false);
  report(true, false);

  // The camera is still on its way when the sound goes off, and the microphone with it.
  await control.toggleVideo();
  control.toggleSound();
  assert.deepEqual(sent, [{ video_enabled: true }, { audio_enabled: false }]);
  report(true, true);
  assert.equal(control.sound, false, 'the report of the camera turns nothing on');
  report(false, true);
  assert.deepEqual([shown(), control.sound], [[false, true], false]);

  // The user turns the microphone on: with it they hear again.
  await control.toggleMicrophone();
  report(true, true);
  assert.deepEqual([shown(), control.sound], [[true, true], true]);
});

test('turning the camera on or off is a message to EC alone, never a change of capture', async () => {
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
  const control = new CallControl(new CallControlState(true, false, true), call, iframe);
  await control.toggleVideo();
  control.onMediaState({
    detail: { data: { audio_enabled: true, video_enabled: true } },
  } as CustomEvent<ElementMediaStateDetail>);
  await control.toggleVideo();
  assert.deepEqual(said, ['ec video true', 'ec video false']);
  assert.equal(CallControl.length, 3, 'nothing to give or take the camera with');
});
