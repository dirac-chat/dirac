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

test('a device the frame was refused is shown as off, and switched off in EC', () => {
  const { control, sent, report, shown } = setup(true, true);
  report(true, true);

  control.onCaptureAnswer({ audio: 'given', video: 'blocked' });
  assert.deepEqual(shown(), [true, false]);
  assert.deepEqual(sent, [{ video_enabled: false }]);

  // EC said before it heard of it that the camera is on.
  report(true, true);
  assert.deepEqual(shown(), [true, false]);
  report(true, false);
  assert.deepEqual(shown(), [true, false]);
});

test('a refused device that is switched on again is asked for, and off if refused again', () => {
  const { control, sent, report, shown } = setup(true, false);
  control.onCaptureAnswer({ audio: 'blocked' });
  report(false, false);
  assert.deepEqual(shown(), [false, false]);

  control.toggleMicrophone();
  assert.deepEqual(sent[sent.length - 1], { audio_enabled: true });
  control.onCaptureAnswer({ audio: 'blocked' });
  report(true, false);
  assert.deepEqual(shown(), [false, false]);
  assert.deepEqual(sent[sent.length - 1], { audio_enabled: false });

  control.toggleMicrophone();
  control.onCaptureAnswer({ audio: 'given' });
  report(true, false);
  assert.deepEqual(shown(), [true, false]);
});

test("a refusal after EC's own shortcut, of which EC reports nothing, is told too", () => {
  const { control, sent, press, shown } = setup(false, false);
  press('m');
  control.onCaptureAnswer({ audio: 'blocked' });
  assert.deepEqual(shown(), [false, false]);
  assert.deepEqual(control.refusedDevices, { audio: 'blocked' });
  assert.deepEqual(sent, [{ audio_enabled: false }]);
  // The next frame asks for it again.
  assert.equal(control.mediaChoices().microphone, true);

  // One of the other device was not asked for with that key.
  control.onCaptureAnswer({ video: 'blocked' });
  assert.deepEqual(control.refusedDevices, { audio: 'blocked' });
});

test('what was dismissed stays so in the next frame until the user asks again', () => {
  const { control } = setup(true, true);
  control.onCaptureAnswer({ audio: 'given', video: 'blocked' });
  control.dismissRefusedDevices();
  assert.deepEqual(control.dismissedDevices(), ['video']);

  const call = { send: async () => ({}) };
  const iframe = { contentDocument: null, contentWindow: null } as unknown as HTMLIFrameElement;
  const next = new CallControl(new CallControlState(true, true, true), call, iframe, {
    dismissed: control.dismissedDevices(),
  });
  next.onCaptureAnswer({ audio: 'given', video: 'blocked' });
  assert.deepEqual(next.refusedDevices, {});
  next.toggleVideo();
  next.onCaptureAnswer({ video: 'blocked' });
  assert.deepEqual(next.refusedDevices, { video: 'blocked' });
});

test('a device the next frame gets after a dismissal, and then loses, is told of', () => {
  const call = { send: async () => ({}) };
  const iframe = { contentDocument: null, contentWindow: null } as unknown as HTMLIFrameElement;
  const next = new CallControl(new CallControlState(true, true, true), call, iframe, {
    dismissed: ['video'],
  });
  next.onCaptureAnswer({ audio: 'given', video: 'given' });
  assert.deepEqual(next.dismissedDevices(), []);
  next.onCaptureAnswer({ video: 'unavailable' });
  assert.deepEqual(next.refusedDevices, { video: 'unavailable' });
});

test('the next frame asks again for what this one was refused', () => {
  const { control } = setup(true, true);
  control.onCaptureAnswer({ audio: 'blocked', video: 'blocked' });
  assert.deepEqual(control.mediaChoices(), { microphone: true, video: true, sound: true });

  // Unless the user switched it on and off since.
  control.toggleVideo();
  control.onCaptureAnswer({ video: 'given' });
  control.toggleVideo();
  assert.equal(control.mediaChoices().video, false);
});

test('a refused device is withheld from the frame until the user asks for it again', () => {
  const { control, press } = setup(true, true);
  assert.equal(control.withholds('video'), false);
  control.onCaptureAnswer({ video: 'blocked' });
  assert.deepEqual([control.withholds('audio'), control.withholds('video')], [false, true]);

  control.toggleVideo();
  assert.equal(control.withholds('video'), false);
  control.onCaptureAnswer({ video: 'blocked' });
  assert.equal(control.withholds('video'), true);

  // Or with EC's own shortcut.
  press('v');
  assert.equal(control.withholds('video'), false);
});

test('an attempt that follows by itself keeps the refusal until the user asks again', () => {
  const { control } = setup(true, true);
  control.onCaptureAnswer({ audio: 'given', video: 'unavailable' });
  const call = { send: async () => ({}) };
  const iframe = { contentDocument: null, contentWindow: null } as unknown as HTMLIFrameElement;
  const next = new CallControl(new CallControlState(true, false, true), call, iframe, {
    refused: control.refusals(),
  });
  assert.deepEqual([next.withholds('audio'), next.withholds('video')], [false, true]);
  assert.deepEqual(next.refusedDevices, { video: 'unavailable' });
  // The frame asks all the same: it stays off, and is told as before.
  next.onCaptureAnswer({ audio: 'given', video: 'blocked' });
  assert.deepEqual([next.microphone, next.video], [true, false]);
  assert.deepEqual(next.refusedDevices, { video: 'unavailable' });
  // The user still wants it, for a start they press for, and the attempt after knows as much.
  assert.equal(next.mediaChoices().video, true);
  assert.deepEqual(next.refusals(), { video: 'unavailable' });

  next.toggleVideo();
  assert.equal(next.withholds('video'), false);
  assert.deepEqual(next.refusals(), {});

  const read = new CallControl(new CallControlState(true, false, true), call, iframe, {
    refused: control.refusals(),
    dismissed: ['video'],
  });
  assert.deepEqual(read.refusedDevices, {});
  assert.equal(read.withholds('video'), true);
});

test('a refusal of what the user has off changes nothing', () => {
  const { control, sent, shown } = setup(false, true);
  control.onCaptureAnswer({ audio: 'blocked' });
  assert.deepEqual(shown(), [false, true]);
  assert.deepEqual(sent, []);
  assert.equal(control.mediaChoices().microphone, false);
});

test('the user is told which devices are refused until they work or it is dismissed', () => {
  const { control } = setup(true, true);
  control.onCaptureAnswer({ audio: 'blocked', video: 'unavailable' });
  assert.deepEqual(control.refusedDevices, { audio: 'blocked', video: 'unavailable' });

  // Asked again: it stays while there is no answer, and as the same one if refused again.
  control.toggleMicrophone();
  const told = control.refusedDevices;
  control.onCaptureAnswer({ audio: 'blocked' });
  assert.equal(control.refusedDevices, told);
  control.toggleMicrophone();
  control.onCaptureAnswer({ audio: 'given' });
  assert.deepEqual(control.refusedDevices, { video: 'unavailable' });
});

test('what was dismissed is told again only after the user asked for that device', () => {
  const { control } = setup(true, true);
  control.onCaptureAnswer({ audio: 'blocked', video: 'blocked' });
  control.dismissRefusedDevices();
  assert.deepEqual(control.refusedDevices, {});

  control.toggleVideo();
  assert.deepEqual(control.refusedDevices, {});
  control.onCaptureAnswer({ video: 'blocked' });
  assert.deepEqual(control.refusedDevices, { video: 'blocked' });
});
