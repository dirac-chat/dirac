import test from 'node:test';
import assert from 'node:assert/strict';
import { CallControl } from './CallControl';
import type { ElementMediaStateDetail } from './types';

type Told = Record<string, unknown>;
type FakeButton = { dataset: { kind?: string }; click: () => void; checked?: boolean };

const globals = globalThis as unknown as { MutationObserver?: unknown };

/** One call: Element Call's page as far as the app reads it, and what the two tell each other. */
const callWith = (microphone: boolean, video: boolean, sound = true) => {
  const told: Told[] = [];
  const parts = new Map<string, FakeButton>();
  const audios: { muted: boolean }[] = [];
  let look: () => void = () => undefined;
  globals.MutationObserver = function Watching(run: () => void) {
    look = run;
    return { observe: () => undefined, disconnect: () => undefined };
  };
  const page = Object.assign(new EventTarget(), {
    querySelector: (selector: string) =>
      Array.from(parts).find(([name]) => selector.includes(name))?.[1] ?? null,
    querySelectorAll: () => audios,
  });
  const control = new CallControl(
    { microphone, video, sound },
    {
      send: async (_: string, data: Told) => {
        told.push(data);
      },
    },
    { contentDocument: page } as unknown as HTMLIFrameElement
  );
  /** Element Call says what is on. */
  const says = (audio?: boolean, camera?: boolean) =>
    control.onMediaState({
      detail: { data: { audio_enabled: audio, video_enabled: camera } },
    } as CustomEvent<ElementMediaStateDetail>);
  const key = (name: string, type: 'keydown' | 'keyup' = 'keydown', held: object = {}) =>
    page.dispatchEvent(Object.assign(new Event(type), { key: name, ...held }));
  return {
    control,
    told,
    parts,
    audios,
    says,
    key,
    /** Something on the page changed. */
    changes: () => look(),
    chooses: () => page.dispatchEvent(new Event('change')),
    on: () => ({ microphone: control.microphone, camera: control.video, sound: control.sound }),
  };
};

/** One in which Element Call has found its devices, and has them as asked. */
const running = (microphone: boolean, video: boolean, sound = true) => {
  const call = callWith(microphone, video, sound);
  call.control.startObserving();
  call.says(false, false);
  call.says(microphone, video);
  call.told.splice(0);
  return call;
};

test('the first word of the devices is answered with how they shall be, and shows nothing', () => {
  const { control, says, told, on } = callWith(true, false);
  let heard = 0;
  control.subscribe(() => {
    heard += 1;
  });
  // Before it has looked for devices all are off.
  says(false, false);
  assert.deepEqual(told, [{ audio_enabled: true, video_enabled: false }]);
  assert.deepEqual(on(), { microphone: true, camera: false, sound: true });
  says(true, false);
  assert.equal(heard, 0, 'no button turned for a moment');
  // After that, off means off.
  says(false, false);
  assert.equal(on().microphone, false);
  assert.equal(heard, 1);
});

test('what was asked for until then is what the first word is answered with', async () => {
  const { control, says, told } = callWith(true, false);
  await control.toggleMicrophone();
  says(false, false);
  assert.deepEqual(told, [
    { audio_enabled: false },
    { audio_enabled: false, video_enabled: false },
  ]);
});

test('devices that Element Call turns on by itself go off again', () => {
  const { says, told, on } = running(false, false);
  says(true, true);
  assert.deepEqual(told, [{ audio_enabled: false, video_enabled: false }]);
  assert.deepEqual(on(), { microphone: false, camera: false, sound: true });
  says(false, false);
  assert.equal(told.length, 1, 'once they are off nothing more is asked');
});

test('only the device that came on by itself is turned off', () => {
  const { says, key, told, on } = running(false, true);
  key('v');
  says(false, false);
  assert.equal(on().camera, false, 'the user turned the camera off in Element Call');
  says(true, false);
  assert.deepEqual(told, [{ audio_enabled: false }]);
});

test('the keys of Element Call count as a press of the user', () => {
  const { says, key, told, on } = running(false, false);
  key('m');
  says(true, false);
  key('v');
  says(true, true);
  assert.deepEqual(on(), { microphone: true, camera: true, sound: true });
  assert.deepEqual(told, []);
  // One press is one change: what follows by itself is not the user's.
  key('v');
  says(true, false);
  says(true, true);
  assert.deepEqual(told, [{ video_enabled: false }]);
});

test('the space bar talks for as long as it is held', () => {
  const { says, key, told, on } = running(false, true);
  [1, 2].forEach(() => {
    key(' ');
    says(true, true);
    assert.equal(on().microphone, true);
    key(' ', 'keyup');
    says(false, true);
    assert.equal(on().microphone, false);
  });
  assert.equal(on().camera, true);
  assert.deepEqual(told, []);
});

test('a shortcut with another key held is none of Element Call’s', () => {
  (['ctrlKey', 'metaKey', 'altKey', 'shiftKey'] as const).forEach((held) => {
    const { says, key, told, on } = running(false, false);
    key('v', 'keydown', { [held]: true });
    key('m', 'keydown', { [held]: true });
    says(true, true);
    assert.deepEqual(told, [{ audio_enabled: false, video_enabled: false }], held);
    assert.deepEqual(on(), { microphone: false, camera: false, sound: true }, held);
  });
});

test('a key makes a device come on only for a while', (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { says, key, told, on } = running(false, false);
  // Nothing came of the key: there is no microphone. One that is plugged in
  // long after it, and that Element Call turns on, is not what was asked for.
  key('m');
  t.mock.timers.tick(60_000);
  says(true, false);
  assert.deepEqual(told, [{ audio_enabled: false }]);
  assert.equal(on().microphone, false);
});

test('a device that is unplugged shows as off, and is on again with its return', () => {
  const { says, told, on } = running(false, true);
  says(false, false);
  assert.equal(on().camera, false);
  says(false, true);
  assert.equal(on().camera, true);
  assert.deepEqual(told, []);
  // The microphone, which was off, comes back too: Element Call would turn it on.
  says(true, true);
  assert.deepEqual(told, [{ audio_enabled: false }]);
  assert.equal(on().microphone, false);
});

test('a new frame begins with what is on, and is wanted so', async () => {
  const { control, says } = running(true, true);
  assert.deepEqual(control.mediaChoices(), { microphone: true, video: true, sound: true });
  // Turned off a moment ago, which this frame did not confirm any more.
  await control.toggleMicrophone();
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: true, sound: true });
  // The camera is gone: it does not come on in the next one by itself.
  says(false, false);
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: false, sound: true });
});

test('a new frame begins with what was chosen when the last one never found a device', () => {
  const { control, says } = callWith(true, false);
  says(false, false);
  assert.deepEqual(control.mediaChoices(), { microphone: true, video: false, sound: true });
  control.toggleSound();
  assert.deepEqual(control.mediaChoices(), { microphone: false, video: false, sound: false });
});

test('a button asks for its own device alone, and shows what came of it', async () => {
  const { control, says, told, on } = running(true, false);
  await control.toggleVideo();
  assert.deepEqual(told, [{ video_enabled: true }]);
  assert.equal(on().camera, false, 'not before Element Call says so');
  says(true, true);
  assert.deepEqual(on(), { microphone: true, camera: true, sound: true });
  await control.toggleVideo();
  assert.deepEqual(told, [{ video_enabled: true }, { video_enabled: false }]);
  assert.equal(CallControl.length, 3, 'there is nothing to take or give a device with');
});

test('a report from before a press asks for nothing again', async () => {
  const { control, says, told, on } = running(true, false);
  await control.toggleMicrophone();
  says(true, true);
  assert.deepEqual(told, [{ audio_enabled: false }, { video_enabled: false }]);
  assert.equal(on().microphone, true, 'it is on until Element Call has turned it off');
  says(false, false);
  assert.equal(on().microphone, false);
});

test('the sound comes back with the microphone, and with no report of anything else', async () => {
  const { control, says, told, on } = running(true, false);
  // The camera is on its way as the sound goes off, and the microphone with it.
  await control.toggleVideo();
  control.toggleSound();
  assert.deepEqual(told, [{ video_enabled: true }, { audio_enabled: false }]);
  says(true, true);
  assert.equal(on().sound, false);
  says(false, true);
  assert.deepEqual(on(), { microphone: false, camera: true, sound: false });
  // Hearing again leaves the microphone off.
  control.toggleSound();
  assert.deepEqual(on(), { microphone: false, camera: true, sound: true });
  control.toggleSound();
  // Pressed, it brings the sound, once it is on.
  await control.toggleMicrophone();
  assert.equal(on().sound, false);
  says(true, true);
  assert.deepEqual(on(), { microphone: true, camera: true, sound: true });
});

test('without the sound nobody is heard, who comes later neither', () => {
  const { control, audios, changes } = running(true, false);
  const quiet = () => audios.map(({ muted }) => muted);
  audios.push({ muted: false }, { muted: false });
  control.toggleSound();
  audios.push({ muted: false });
  changes();
  assert.deepEqual(quiet(), [true, true, true]);
  control.toggleSound();
  assert.deepEqual(quiet(), [false, false, false]);
  // Someone Element Call itself keeps quiet stays so.
  audios[1].muted = true;
  changes();
  assert.deepEqual(quiet(), [false, true, false]);
});

test('a call that begins without the sound is quiet from its first word on', () => {
  const { audios, says } = callWith(false, false, false);
  audios.push({ muted: false });
  says(false, false);
  assert.deepEqual(audios, [{ muted: true }]);
});

test('who follows a call hears of every change once', () => {
  const { control, says, key } = running(true, false);
  let heard = 0;
  const stop = control.subscribe(() => {
    heard += 1;
  });
  says(true, false);
  assert.equal(heard, 0, 'nothing changed');
  const before = control.getSnapshot();
  key('v');
  says(true, true);
  assert.equal(heard, 1);
  assert.notEqual(control.getSnapshot(), before);
  stop();
  says(false, true);
  assert.equal(heard, 1);
});

test('Share follows Element Call’s own button, until the call is left', () => {
  const { control, parts, changes } = running(true, false);
  const share: FakeButton = {
    dataset: { kind: 'secondary' },
    click: () => {
      share.dataset.kind = share.dataset.kind === 'primary' ? 'secondary' : 'primary';
    },
  };
  parts.set('incall_screenshare', share);
  changes();
  assert.equal(control.getSnapshot().sharing, undefined, 'not offered');
  control.setScreenshareOffered(true);
  assert.equal(control.getSnapshot().sharing, false);
  control.toggleScreenshare();
  changes();
  assert.equal(control.getSnapshot().sharing, true);
  parts.delete('incall_screenshare');
  changes();
  assert.equal(control.getSnapshot().sharing, undefined);
  parts.set('incall_screenshare', share);
  control.setLeaving();
  assert.equal(control.getSnapshot().sharing, undefined);
});

test('the layout is known when Element Call changes it by itself', () => {
  const { control, parts, chooses } = running(true, false);
  const layouts: Record<string, FakeButton> = {};
  ['spotlight', 'grid'].forEach((name) => {
    layouts[name] = {
      dataset: {},
      checked: name === 'grid',
      click: () => {
        Object.entries(layouts).forEach(([other, one]) =>
          Object.assign(one, { checked: other === name })
        );
        chooses();
      },
    };
    parts.set(`value="${name}"`, layouts[name]);
  });
  chooses();
  assert.equal(control.getSnapshot().spotlight, false);
  layouts.spotlight.click();
  assert.equal(control.getSnapshot().spotlight, true);
  control.setLayout('grid');
  assert.equal(control.getSnapshot().spotlight, false);
});
