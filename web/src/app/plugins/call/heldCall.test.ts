import test, { mock } from 'node:test';
import assert from 'node:assert/strict';
import type { CallStartParams } from '../../hooks/useCallEmbed';
import type { ShellCall } from '../../utils/shellCall';
import { CallControl } from './CallControl';
import { CallRetry, CALL_RETRY_DELAYS_MS } from './CallRetry';
import { type CapturedDevice, type CaptureAnswer, followFrameDevices } from './frameDevices';
import { doAsked, goesOn, OngoingCall } from './ongoingCall';
import { nextAttemptParams, reconnectParams, startParams } from './startParams';
import type { ElementMediaStateDetail } from './types';

// Calls that a phone call holds, with the classes of the page: what Element
// Call is asked, what is on, and what the shell hears.

const M_OFF = { audio_enabled: false };
const C_OFF = { video_enabled: false };
const BOTH_OFF = { ...M_OFF, ...C_OFF };
const M_ON = { audio_enabled: true };
const C_ON = { video_enabled: true };
const ROOM = '!hall:example.org';

const globals = globalThis as unknown as { MutationObserver?: unknown };

type Before = ConstructorParameters<typeof CallControl>[3];

/** A frame with Element Call, as far as the app reads it. */
const makeFrame = (
  { microphone = true, video = false, sound = true } = {},
  before: Before = undefined
) => {
  const sent: object[] = [];
  const audios = [{ muted: false }];
  globals.MutationObserver = function Watching() {
    return { observe: () => undefined, disconnect: () => undefined };
  };
  const page = Object.assign(new EventTarget(), {
    querySelector: () => null,
    querySelectorAll: () => audios,
    activeElement: null as unknown,
  });
  const control = new CallControl(
    { microphone, video, sound },
    {
      send: async (_: string, data: object) => {
        sent.push(data);
      },
    },
    { contentDocument: page } as unknown as HTMLIFrameElement,
    before
  );
  const says = (audio: boolean, camera: boolean) =>
    control.onMediaState({
      detail: { data: { audio_enabled: audio, video_enabled: camera } },
    } as CustomEvent<ElementMediaStateDetail>);
  return {
    control,
    page,
    says,
    /** What Element Call was asked since the last look. */
    asked: () => sent.splice(0),
    key: (name: string, type: 'keydown' | 'keyup' = 'keydown') => {
      const event = Object.assign(new Event(type), { key: name });
      const stopped = mock.method(event, 'stopPropagation');
      page.dispatchEvent(event);
      return { reachesElementCall: stopped.mock.callCount() === 0 };
    },
    /** M, C and S, as the buttons show them. */
    shows: () => {
      const { microphone: m, video: c, sound: s } = control.getSnapshot();
      assert.deepEqual([control.microphone, control.video, control.sound], [m, c, s]);
      return [m && 'M', c && 'C', s && 'S'].filter(Boolean).join(' ');
    },
    /** M, C and S, as the user chose them. */
    chosen: () => {
      const { microphone: m, video: c, sound: s } = control.mediaChoices();
      return [m && 'M', c && 'C', s && 'S'].filter(Boolean).join(' ');
    },
    othersAreHeard: () => audios.every(({ muted }) => !muted),
  };
};

/** One in which Element Call has found its devices, and has them as asked. */
const running = (on: { microphone?: boolean; video?: boolean; sound?: boolean } = {}) => {
  const frame = makeFrame(on);
  frame.control.startObserving();
  frame.says(false, false);
  frame.says(on.microphone ?? true, on.video ?? false);
  frame.asked();
  return frame;
};

test('a held call is silent, and goes on as it was', () => {
  const { control, says, asked, shows, chosen, othersAreHeard } = running();
  control.hold();
  assert.deepEqual(asked(), [BOTH_OFF]);
  assert.equal(shows(), '', 'at once, and not only when Element Call says so');
  assert.equal(othersAreHeard(), false);
  says(false, false);
  says(true, false);
  assert.deepEqual(asked(), [M_OFF], 'nothing comes on by itself');
  assert.equal(shows(), '');
  assert.equal(chosen(), 'M S');
  control.hold();
  assert.deepEqual(asked(), [], 'held already');
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
  assert.equal(shows(), 'S', 'the sound at once, the microphone when it is there');
  assert.equal(othersAreHeard(), true);
  says(true, false);
  assert.equal(shows(), 'M S');
  control.resume();
  assert.deepEqual(asked(), []);
  assert.equal(shows(), 'M S');
});

test('a hold that ends while the call loads leaves nothing on that shows as off', () => {
  // Element Call begins with all on, says so once, and nothing more if it is to stay so.
  const frame = makeFrame({ microphone: true, video: true }, { held: true });
  frame.control.resume();
  frame.says(true, true);
  assert.equal(frame.shows(), 'M C S');
  // Held still: it is told to turn them off.
  const held = makeFrame({ microphone: true, video: true }, { held: true });
  held.says(true, true);
  assert.deepEqual(held.asked(), [BOTH_OFF]);
  assert.equal(held.shows(), '');
  held.says(false, false);
  held.control.resume();
  held.says(true, true);
  assert.equal(held.shows(), 'M C S');
});

test('the keys of Element Call do nothing in a held call', () => {
  const { control, says, asked, key, shows } = running({ microphone: false, video: true });
  control.hold();
  asked();
  assert.equal(key('m').reachesElementCall, false);
  assert.equal(key(' ').reachesElementCall, false);
  assert.equal(key('v').reachesElementCall, false);
  // It may hear that the bar was let go of: with that it only goes off.
  assert.equal(key(' ', 'keyup').reachesElementCall, true);
  says(true, false);
  assert.deepEqual(asked(), [M_OFF]);
  control.resume();
  assert.deepEqual(asked(), [C_ON]);
  assert.equal(shows(), 'S');
  assert.equal(key('m').reachesElementCall, true);
});

test('what the user chooses during a hold is how the call goes on', async () => {
  const { control, asked, shows, chosen } = running({ video: true });
  control.hold();
  asked();
  await doAsked('mute', control);
  assert.deepEqual(asked(), []);
  assert.equal(chosen(), 'C S');
  control.resume();
  assert.deepEqual(asked(), [C_ON]);

  // Turned on, it brings the sound along, as without a hold.
  const quiet = running({ microphone: false, sound: false });
  quiet.control.hold();
  quiet.asked();
  await doAsked('unmute', quiet.control);
  assert.deepEqual(quiet.asked(), []);
  assert.equal(quiet.shows(), '');
  quiet.control.resume();
  assert.deepEqual(quiet.asked(), [M_ON]);
  assert.equal(quiet.shows(), 'S');
  assert.equal(shows(), 'S');
});

test('who switched a device right before a hold has it so after it', async () => {
  const muted = running({ video: true });
  await muted.control.toggleMicrophone();
  muted.control.hold();
  muted.asked();
  muted.control.resume();
  assert.deepEqual(muted.asked(), [C_ON]);

  const heard = running({ microphone: false });
  await heard.control.toggleMicrophone();
  heard.control.hold();
  heard.asked();
  heard.control.resume();
  assert.deepEqual(heard.asked(), [M_ON]);
});

test('so has who switched it with a key of Element Call', () => {
  const camera = running({ microphone: false, video: true });
  camera.key('v');
  camera.control.hold();
  assert.deepEqual(camera.asked(), [BOTH_OFF]);
  camera.control.resume();
  assert.deepEqual(camera.asked(), []);
  assert.equal(camera.chosen(), 'S');

  // Element Call turns it on by itself all the same.
  const microphone = running();
  microphone.key('m');
  microphone.control.hold();
  microphone.asked();
  microphone.says(true, false);
  microphone.says(false, false);
  microphone.says(true, false);
  microphone.asked();
  microphone.control.resume();
  assert.deepEqual(microphone.asked(), []);
  assert.equal(microphone.chosen(), 'S');

  // One switched on by a key goes off again in the hold, and is on after it.
  const on = running({ microphone: false });
  on.key('m');
  on.control.hold();
  on.asked();
  on.says(true, false);
  assert.deepEqual(on.asked(), [M_OFF]);
  on.control.resume();
  assert.deepEqual(on.asked(), [M_ON]);
});

test('a key pressed twice before a hold switches back', () => {
  const { key, control, asked } = running();
  key('m');
  key('m');
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
});

test('what Element Call reports after its keys is the choice, whatever they add up to', async () => {
  // It shows as off, so nothing but the user turns it on.
  const twice = running();
  twice.key('m');
  twice.key('m');
  twice.says(false, false);
  assert.equal(twice.shows(), 'S');
  twice.says(true, false);
  assert.deepEqual(twice.asked(), [M_OFF]);

  const both = running();
  await both.control.toggleMicrophone();
  both.key('m');
  both.asked();
  both.says(false, false);
  both.says(true, false);
  assert.deepEqual(both.asked(), [M_OFF]);

  // And what shows as on is on in the next frame, and after a hold.
  const camera = running();
  await camera.control.toggleVideo();
  camera.key('v');
  camera.asked();
  camera.says(true, true);
  assert.equal(camera.shows(), 'M C S');
  assert.equal(camera.chosen(), 'M C S');
  camera.control.hold();
  camera.asked();
  camera.control.resume();
  assert.deepEqual(camera.asked(), [{ ...M_ON, ...C_ON }]);

  // A tap of the bar chooses nothing.
  const tapped = running({ microphone: false });
  tapped.key(' ');
  tapped.key(' ', 'keyup');
  tapped.says(true, false);
  tapped.says(false, false);
  tapped.says(true, false);
  assert.deepEqual(tapped.asked(), [M_OFF]);
});

test('a camera switched off by a key before it came on stays off for good', async (t) => {
  t.mock.timers.enable({ apis: ['Date'] });
  const { control, key, says, asked, chosen } = running();
  await control.toggleVideo();
  key('v');
  assert.equal(chosen(), 'M S');
  t.mock.timers.tick(11_000);
  assert.equal(chosen(), 'M S');
  asked();
  says(true, true);
  assert.deepEqual(asked(), [C_OFF], 'also when Element Call turns it on by itself');
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
});

test('keys pressed in a frame that failed choose nothing', () => {
  const { control, key, shows, chosen } = running({ microphone: false });
  control.setFailed();
  key('m');
  assert.equal(shows(), 'S');
  assert.equal(chosen(), 'S');
});

test('letters typed in Element Call choose nothing', () => {
  const { key, page, control, asked } = running({ microphone: false });
  page.activeElement = { closest: () => ({}), matches: () => false };
  key('m');
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), []);
});

test('who only talks with the space bar is muted after a hold', () => {
  const reported = running({ microphone: false });
  reported.key(' ');
  reported.says(true, false);
  assert.equal(reported.shows(), 'M S');
  reported.control.hold();
  reported.asked();
  reported.key(' ', 'keyup');
  reported.control.resume();
  assert.deepEqual(reported.asked(), []);
  assert.equal(reported.chosen(), 'S');

  // Not reported yet, or let go of a moment ago.
  const quick = running({ microphone: false });
  quick.key(' ');
  quick.control.hold();
  quick.asked();
  quick.control.resume();
  assert.deepEqual(quick.asked(), []);
  const tapped = running({ microphone: false });
  tapped.key(' ');
  tapped.key(' ', 'keyup');
  tapped.says(true, false);
  tapped.says(false, false);
  tapped.control.hold();
  tapped.asked();
  tapped.control.resume();
  assert.deepEqual(tapped.asked(), []);
});

test('the microphone switched on ends talking with the bar, also one never let go of', async () => {
  const { control, key, says, asked } = running({ microphone: false });
  key(' ');
  says(true, false);
  await control.toggleMicrophone();
  says(false, false);
  await control.toggleMicrophone();
  says(true, false);
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
});

test('a second hold before the devices are back changes nothing', () => {
  const { control, asked, says, shows } = running({ video: true });
  control.hold();
  control.resume();
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), [{ ...M_ON, ...C_ON }]);
  says(true, true);
  assert.equal(shows(), 'M C S');
});

test('after a hold a press asks for the opposite of what shows', async () => {
  const { control, asked, says, shows } = running();
  control.hold();
  control.resume();
  asked();
  await control.toggleMicrophone();
  assert.deepEqual(asked(), [M_ON]);
  // And no sound takes along the microphone that is on its way.
  control.toggleSound();
  assert.deepEqual(asked(), [M_OFF]);
  says(false, false);
  assert.equal(shows(), '');

  const camera = running();
  await camera.control.toggleVideo();
  await camera.control.toggleVideo();
  assert.deepEqual(camera.asked(), [C_ON, C_ON]);
});

test('outside the page a device counts as chosen through a hold, and until it is back', async () => {
  const { control, says } = running({ video: true });
  const told = () => {
    const { heard, seen } = control.getSnapshot();
    return [heard && 'M', seen && 'C'].filter(Boolean).join(' ');
  };
  control.hold();
  assert.equal(told(), 'M C');
  await doAsked('mute', control);
  assert.equal(told(), 'C');
  await doAsked('unmute', control);
  control.resume();
  assert.equal(told(), 'M C');
  says(true, false);
  assert.equal(told(), 'M C');
  says(true, true);
  // Without a hold it is on, or off, once Element Call says so.
  await control.toggleVideo();
  assert.equal(told(), 'M C');
  says(true, false);
  assert.equal(told(), 'M');
  await control.toggleVideo();
  assert.equal(told(), 'M');
  says(true, true);
  assert.equal(told(), 'M C');
});

test('a phone call that ends while the user hangs up switches nothing on', () => {
  const { control, asked } = running();
  control.hold();
  control.setLeaving();
  asked();
  control.resume();
  assert.deepEqual(asked(), []);
});

test('a refusal outlives a hold, and nothing is asked for again', () => {
  const { control, asked } = running({ video: true });
  control.onCaptureAnswer({ video: 'blocked' });
  control.hold();
  asked();
  assert.deepEqual(control.getSnapshot().refused, { video: 'blocked' });
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
  assert.equal(control.withholds('video'), true);
  assert.deepEqual(control.getSnapshot().refused, { video: 'blocked' });
  // Refused after the hold, it is a refusal as any other.
  control.onCaptureAnswer({ audio: 'blocked' });
  assert.deepEqual(asked(), [M_OFF]);
  assert.deepEqual(control.getSnapshot().refused, { audio: 'blocked', video: 'blocked' });
});

test('what showed as off before a hold is off after it, whoever turned it off', () => {
  // Element Call mutes who joins a large call.
  const muted = running();
  muted.says(false, false);
  assert.equal(muted.shows(), 'S');
  muted.control.hold();
  muted.asked();
  muted.control.resume();
  assert.deepEqual(muted.asked(), []);
  muted.says(true, false);
  assert.deepEqual(muted.asked(), [M_OFF], 'nor does it come on by itself');

  // A camera that is unplugged.
  const { control, says, asked, chosen } = running({ video: true });
  says(true, false);
  control.hold();
  asked();
  control.resume();
  assert.deepEqual(asked(), [M_ON]);
  assert.equal(chosen(), 'M S');
});

/** What a frame gets that asks the browser for devices, which answers when `give` is called. */
const capture = (held: () => boolean) => {
  const asked: string[] = [];
  const told: Partial<Record<CapturedDevice, CaptureAnswer>>[] = [];
  const tracks: { live: boolean; stop: () => void }[] = [];
  let answer: { give: () => void; refuse: () => void } | undefined;
  const mediaDevices = {
    getUserMedia: (constraints?: MediaStreamConstraints) =>
      new Promise<MediaStream>((resolve, reject) => {
        asked.push(`browser ${Object.keys(constraints ?? {}).join('+')}`);
        answer = {
          give: () => {
            const track = {
              live: true,
              stop: () => {
                track.live = false;
              },
            };
            tracks.push(track);
            resolve({ getTracks: () => [track] } as unknown as MediaStream);
          },
          refuse: () => reject(new DOMException('No', 'NotAllowedError')),
        };
      }),
  };
  followFrameDevices(
    mediaDevices,
    (one) => told.push(one),
    true,
    async (devices) => {
      asked.push(`system ${devices.join('+')}`);
      return devices;
    },
    undefined,
    held
  );
  const settled = () =>
    new Promise((resolve) => {
      setTimeout(resolve);
    });
  return {
    get: () => mediaDevices.getUserMedia({ audio: true, video: true }),
    asked,
    told,
    tracks,
    settled,
    give: () => answer?.give(),
    refuse: () => answer?.refuse(),
  };
};

test('a held call gets no device, and nobody is asked for one', async () => {
  const { control } = running({ video: true });
  const frame = capture(() => control.held);
  control.hold();
  await assert.rejects(frame.get(), { name: 'NotAllowedError' });
  assert.deepEqual(frame.asked, []);
  assert.deepEqual(frame.told, []);
  control.resume();
  const got = frame.get();
  await frame.settled();
  frame.give();
  await got;
  assert.deepEqual(frame.asked, ['system audio+video', 'browser audio+video']);
  assert.deepEqual(frame.told, [{ audio: 'given', video: 'given' }]);
});

test('a device that comes once the call is held is stopped', async () => {
  const { control } = running({ video: true });
  const frame = capture(() => control.held);
  const got = frame.get();
  await frame.settled();
  control.hold();
  frame.give();
  await assert.rejects(got, { name: 'NotAllowedError' });
  assert.deepEqual(
    frame.tracks.map(({ live }) => live),
    [false]
  );
  assert.equal(frame.asked.length, 2, 'nor is one of them asked for alone');
  assert.deepEqual(frame.told, []);

  // Refused in the hold: asked again after it, and told then.
  control.resume();
  const again = frame.get();
  await frame.settled();
  control.hold();
  frame.refuse();
  await assert.rejects(again, { name: 'NotAllowedError' });
  assert.deepEqual(frame.told, []);

  // Held between the system's answer and the browser's question.
  control.resume();
  frame.asked.splice(0);
  const third = frame.get();
  control.hold();
  await assert.rejects(third, { name: 'NotAllowedError' });
  assert.deepEqual(frame.asked, ['system audio+video']);
});

test('a frame that connects after its time sends only what was chosen', () => {
  const { control, says, asked, shows, chosen } = running({ microphone: false, video: true });
  control.setFailed();
  assert.deepEqual(asked(), []);
  says(true, true);
  assert.deepEqual(asked(), [M_OFF]);
  assert.equal(shows(), 'C S');
  assert.equal(chosen(), 'C S');
  control.hold();
  assert.deepEqual(asked(), [BOTH_OFF]);
  says(true, true);
  assert.deepEqual(asked(), [BOTH_OFF]);
  assert.equal(chosen(), 'C S');
});

test('nor does it go on sending what is off since', async () => {
  const { control, key, says, asked, shows } = running({ microphone: false });
  key(' ');
  says(true, false);
  control.setFailed();
  assert.deepEqual(asked(), [M_OFF], 'the bar is let go of unheard');
  assert.equal(shows(), 'S');
  await control.toggleMicrophone();
  assert.deepEqual(asked(), [], 'turned on in the next frame');
  assert.equal(shows(), 'M S');
  await control.toggleMicrophone();
  assert.deepEqual(asked(), [M_OFF]);
  assert.equal(shows(), 'S');
});

/** What the next attempt reads of a frame. */
const leftBy = ({ control, connected }: { control: CallControl; connected: boolean }) => ({
  connected,
  mediaChoices: () => control.mediaChoices(),
  dismissedDevices: () => control.dismissedDevices(),
  refusals: () => control.refusals(),
});

/**
 * One window around a call: its attempts, each with a frame of its own, and the shell, which
 * says of each new call whether a phone call holds it.
 */
const makeWindow = (pref = { microphone: true, video: false, sound: true }) => {
  type Frame = ReturnType<typeof makeFrame>;
  let frame: (Frame & { connected: boolean }) | undefined;
  let error: 'failed' | undefined;
  const heard: string[] = [];
  let ids = 0;
  let phoneCall = false;
  let stated: string | undefined;
  let last: ShellCall | undefined;
  const ongoing = new OngoingCall(
    {
      set: async (call) => {
        last = call;
        heard.push(`${call.id}${call.muted ? ' muted' : ''}${call.camera ? ' camera' : ''}`);
      },
      end: async (id) => heard.push(`end ${id}`),
    },
    () => {
      ids += 1;
      return `call${ids}`;
    }
  );
  const begins: string[] = [];
  const retry: CallRetry<CallStartParams> = new CallRetry<CallStartParams>(
    ({ room, pref: chosen, ...params }) => {
      const held = frame?.control.held;
      frame = { ...makeFrame(chosen, { ...params, held }), connected: false };
      error = undefined;
      begins.push(`${held ? 'held ' : ''}${frame.shows()}`);
      assert.equal(room.roomId, ROOM);
    },
    () => undefined
  );
  const tell = (answers?: number) => {
    const goes = frame && goesOn(error, retry.attempt?.phase);
    const { heard: isHeard, seen, silent } = frame?.control.getSnapshot() ?? {};
    ongoing.tell(
      goes
        ? {
            account: '@ada:example.org',
            roomId: ROOM,
            name: 'Hall',
            direct: false,
            muted: !isHeard,
            camera: seen === true,
            held: silent === true,
            connected: frame?.connected === true,
          }
        : undefined,
      answers
    );
  };
  const ask = async (what: Parameters<typeof doAsked>[0]) => {
    if (!ongoing.id || !frame) return;
    await doAsked(what, frame.control);
    tell(1);
  };
  /** The page tells of its call, and a new one hears how it is. */
  const update = async () => {
    tell();
    if (ongoing.id === stated) return;
    stated = ongoing.id;
    await ask(phoneCall ? 'hold' : 'resume');
  };
  const now = () => {
    assert.ok(frame);
    return frame;
  };
  return {
    now,
    begins,
    ask,
    start: async () => {
      retry.start(startParams(ROOM, false, false, pref));
      await update();
    },
    /** The shell says so only while it knows of a call. */
    phone: async (held: boolean) => {
      phoneCall = held;
      await ask(held ? 'hold' : 'resume');
    },
    connects: () => {
      now().connected = true;
      retry.connected(ROOM);
    },
    fails: async () => {
      error = 'failed';
      now().control.setFailed();
      retry.failed(ROOM, now().connected, undefined, nextAttemptParams(leftBy(now())));
      await update();
    },
    next: async (tries = 0) => {
      mock.timers.tick(CALL_RETRY_DELAYS_MS[tries]);
      await update();
    },
    /** Something of the call changed. */
    tells: async () => {
      await update();
      for (let i = 0; i < 20; i += 1) await Promise.resolve(); // eslint-disable-line no-await-in-loop
    },
    reconnect: async () => {
      retry.retry(reconnectParams(leftBy(now())));
      await update();
    },
    ends: async () => {
      retry.cancel();
      frame = undefined;
      await update();
    },
    /** What the shell heard since the last look, and what it has the microphone at. */
    shellHeard: async () => {
      // What is told goes out one after the other.
      for (let i = 0; i < 20; i += 1) await Promise.resolve(); // eslint-disable-line no-await-in-loop
      return heard.splice(0);
    },
    muted: () => last?.muted,
    /** Whether the notification says that the call is on hold. */
    saysHeld: () => last?.held,
  };
};

const withTimers =
  (run: () => Promise<void>) =>
  async (t: { mock: { method: typeof mock.method; timers: typeof mock.timers } }) => {
    mock.timers.enable({ apis: ['setTimeout'] });
    t.mock.method(console, 'warn', () => undefined);
    try {
      await run();
    } finally {
      mock.timers.reset();
    }
  };

test(
  'the shell hears of a hold as done only once nothing is sent',
  withTimers(async () => {
    const call = makeWindow();
    await call.start();
    call.connects();
    call.now().says(true, false);
    await call.shellHeard();
    await call.phone(true);
    await call.shellHeard();
    assert.equal(call.saysHeld(), false, 'the microphone is still on');
    call.now().says(false, false);
    await call.tells();
    assert.equal(call.saysHeld(), true);
    await call.phone(false);
    await call.shellHeard();
    assert.equal(call.saysHeld(), false);
  })
);

/** A running call whose devices can be stopped; `silent` is when the user reads of the hold. */
const stoppable = (on: Parameters<typeof makeFrame>[0], before: Before = {}) => {
  const live = new Set<CapturedDevice>(['audio']);
  const stop = mock.fn(() => {
    const stopped = [...live];
    live.clear();
    return stopped;
  });
  const frame = makeFrame(on, {
    ...before,
    frameDevices: () => ({ stop, has: (device) => live.has(device) }),
  });
  return {
    ...frame,
    silent: () => frame.control.getSnapshot().silent,
    stops: () => stop.mock.callCount(),
    live,
  };
};

test(
  'the user reads of a hold once Element Call has turned both off',
  withTimers(async () => {
    const { control, says, silent, stops } = stoppable({ microphone: true, video: true });
    says(true, true);
    control.hold();
    assert.equal(control.getSnapshot().held, true, 'the buttons are off at once');
    assert.equal(silent(), false);
    says(false, true);
    assert.equal(silent(), false, 'the camera is still on');
    says(false, false);
    assert.equal(silent(), true);
    mock.timers.tick(5_000);
    assert.equal(stops(), 0, 'nothing is stopped that Element Call turned off');
    says(true, false);
    assert.equal(stops(), 1, 'but what then comes on by itself');
    control.resume();
    assert.equal(silent(), false);
  })
);

test(
  'an Element Call that does not answer has its devices stopped',
  withTimers(async () => {
    const { control, says, silent, stops } = stoppable({ microphone: true });
    says(true, false);
    const heard = mock.fn();
    control.subscribe(heard);
    control.hold();
    mock.timers.tick(499);
    assert.deepEqual([silent(), stops()], [false, 0]);
    const before = heard.mock.callCount();
    mock.timers.tick(1);
    assert.deepEqual([silent(), stops()], [true, 1]);
    assert.ok(heard.mock.callCount() > before, 'and the page is told');

    // Over before that, nothing is stopped, also not in the next hold's time.
    control.resume();
    says(false, false);
    says(true, false);
    control.hold();
    mock.timers.tick(300);
    control.resume();
    mock.timers.tick(300);
    assert.deepEqual([silent(), stops()], [false, 1]);

    // A device on its way may be there though Element Call says that all is off.
    says(false, false);
    control.hold();
    says(false, false);
    assert.equal(silent(), false);
    mock.timers.tick(500);
    assert.deepEqual([silent(), stops()], [true, 2]);
  })
);

test(
  'a microphone that comes on after a hold that stopped it is opened anew, once',
  withTimers(async () => {
    const begin = async () => {
      const frame = stoppable({ microphone: false });
      frame.says(false, false);
      await frame.control.toggleMicrophone();
      frame.control.hold();
      mock.timers.tick(500);
      assert.equal(frame.stops(), 1);
      frame.control.resume();
      frame.asked();
      return frame;
    };
    // Element Call goes on turning it on, with what was stopped.
    const { says, asked, shows, chosen, live } = await begin();
    says(true, false);
    assert.deepEqual(asked(), [M_OFF, M_ON]);
    assert.equal(shows(), 'S', 'it does not show as on while nobody hears it');
    assert.equal(chosen(), 'M S');
    says(false, false);
    live.add('audio');
    says(true, false);
    assert.deepEqual(asked(), []);
    assert.equal(shows(), 'M S');
    live.clear();
    says(false, false);
    says(true, false);
    assert.deepEqual(asked(), [], 'later it is as without a hold');

    const opened = await begin();
    opened.live.add('audio');
    opened.says(true, false);
    assert.deepEqual(opened.asked(), []);
    assert.equal(opened.shows(), 'M S');

    // Talking with the bar is no choice: it goes off, and the bar has to be pressed again.
    const talks = stoppable({ microphone: false });
    talks.control.startObserving();
    talks.says(false, false);
    talks.key(' ');
    talks.control.hold();
    mock.timers.tick(500);
    assert.equal(talks.stops(), 1);
    talks.control.resume();
    talks.key(' ');
    talks.asked();
    talks.says(true, false);
    assert.deepEqual(talks.asked(), [M_OFF]);
    talks.key(' ', 'keyup');
    talks.says(false, false);
    assert.equal(talks.shows(), 'S');
    assert.equal(talks.chosen(), 'S');

    // Muted meanwhile, it only goes off.
    const muted = await begin();
    muted.control.setMicrophone(false);
    muted.asked();
    muted.says(true, false);
    assert.deepEqual(muted.asked(), [M_OFF]);
  })
);

test(
  'where nothing can be on, the user reads of a hold at once',
  withTimers(async () => {
    const off = stoppable({ microphone: false });
    off.says(false, false);
    off.control.hold();
    assert.deepEqual([off.silent(), off.stops()], [true, 0]);

    const begins = stoppable({ microphone: true }, { held: true });
    assert.equal(begins.silent(), true, 'a frame that begins held');

    const failed = stoppable({ microphone: true });
    failed.says(true, false);
    failed.control.setFailed();
    failed.control.hold();
    assert.deepEqual([failed.silent(), failed.stops()], [true, 1], 'between two attempts');

    const fails = stoppable({ microphone: true });
    fails.says(true, false);
    fails.control.hold();
    fails.control.setFailed();
    assert.deepEqual([fails.silent(), fails.stops()], [true, 1]);
  })
);

test(
  'an attempt during a phone call begins held',
  withTimers(async () => {
    const call = makeWindow();
    await call.start();
    await call.fails();
    await call.phone(true);
    await call.next();
    assert.deepEqual(call.begins, ['M S', 'held ']);
    const { says, asked, shows, control } = call.now();
    says(false, false);
    assert.deepEqual(asked(), [BOTH_OFF], 'its first word is answered so');
    says(true, false);
    assert.deepEqual(asked(), [M_OFF]);
    assert.equal(call.muted(), false, 'the shell hears the choice');
    await call.phone(false);
    assert.deepEqual(asked(), [M_ON]);
    says(true, false);
    assert.equal(shows(), 'M S');
    assert.equal(control.held, false);
    assert.ok((await call.shellHeard()).every((one) => one === 'call1'));
  })
);

test(
  'a phone call that ends between two attempts holds none of them',
  withTimers(async () => {
    const before = makeWindow();
    await before.start();
    await before.phone(true);
    await before.fails();
    await before.phone(false);
    assert.equal(before.now().shows(), 'M S', 'the choice, which no frame reports');
    await before.next();
    assert.deepEqual(before.begins, ['M S', 'M S']);

    const between = makeWindow();
    await between.start();
    await between.fails();
    await between.phone(true);
    await between.phone(false);
    await between.next();
    assert.deepEqual(between.begins, ['M S', 'M S']);

    const muted = makeWindow({ microphone: false, video: false, sound: true });
    await muted.start();
    await muted.fails();
    await muted.phone(true);
    await muted.phone(false);
    await muted.next();
    assert.deepEqual(muted.begins, ['S', 'S']);
    assert.equal(muted.muted(), true);
  })
);

test(
  'an attempt begins with the choice of its own moment, which a failed frame does not change',
  withTimers(async () => {
    const call = makeWindow();
    await call.start();
    call.now().says(false, false);
    await call.fails();
    call.now().says(true, false);
    call.now().says(false, false);
    assert.equal(call.now().chosen(), 'M S');
    await call.ask('mute');
    assert.equal(call.now().shows(), 'S', 'at once');
    assert.equal(call.muted(), true);
    await call.next();
    assert.deepEqual(call.begins, ['M S', 'S']);
    // Muted during a hold, and between two attempts at once.
    await call.fails();
    await call.phone(true);
    await call.ask('unmute');
    await call.next(1);
    assert.deepEqual(call.begins.slice(2), ['held ']);
    assert.equal(call.muted(), false);
    assert.equal(call.now().chosen(), 'M S');
  })
);

test(
  'an attempt right after a hold begins with the devices still on their way',
  withTimers(async () => {
    const call = makeWindow({ microphone: true, video: true, sound: true });
    await call.start();
    await call.phone(true);
    await call.phone(false);
    await call.fails();
    await call.next();
    assert.deepEqual(call.begins, ['M C S', 'M C S']);
  })
);

test(
  'a call that failed for good begins again as the phone is by then',
  withTimers(async () => {
    const over = makeWindow();
    await over.start();
    over.connects();
    await over.phone(true);
    await over.fails();
    assert.equal((await over.shellHeard()).pop(), 'end call1');
    // The phone call ends, and nobody says so: there is no call for it.
    await over.phone(false);
    assert.equal(over.now().control.held, true);
    await over.reconnect();
    assert.deepEqual(over.begins, ['M S', 'held ']);
    assert.ok((await over.shellHeard()).every((one) => one === 'call2'));
    assert.equal(over.now().control.held, false, 'the shell said how it is');
    assert.equal(over.now().chosen(), 'M S');

    const still = makeWindow();
    await still.start();
    still.connects();
    await still.phone(true);
    await still.fails();
    await still.reconnect();
    assert.equal(still.now().control.held, true);
    assert.equal(still.now().shows(), '');
    still.now().asked();
    await still.phone(false);
    assert.deepEqual(still.now().asked(), [M_ON]);
  })
);

test(
  'a call after the held one was ended begins as any other',
  withTimers(async () => {
    const call = makeWindow();
    await call.start();
    await call.phone(true);
    await call.ends();
    await call.phone(false);
    await call.start();
    assert.deepEqual(call.begins, ['M S', 'M S']);
    await call.ends();
    // One that begins during a phone call is held once the shell has heard of it.
    await call.phone(true);
    await call.start();
    assert.equal(call.begins[2], 'M S');
    assert.equal(call.now().control.held, true);
  })
);

test('what is asked for and is so already changes nothing', async () => {
  const { control, asked, shows } = running();
  await doAsked('unmute', control);
  await doAsked('resume', control);
  assert.deepEqual(asked(), []);
  const muted = running({ microphone: false });
  await doAsked('mute', muted.control);
  assert.deepEqual(muted.asked(), []);
  assert.equal(shows(), 'M S');
});

test('a switch asked for outside the page is answered once it is reported, or late', async () => {
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const { control, asked, says } = running();
    let answered = 0;
    const done = () => {
      answered += 1;
    };
    const settled = async () => {
      for (let i = 0; i < 5; i += 1) await Promise.resolve(); // eslint-disable-line no-await-in-loop
    };
    const mute = doAsked('mute', control).then(done);
    assert.deepEqual(asked(), [M_OFF]);
    await settled();
    assert.equal(answered, 0);
    assert.equal(control.getSnapshot().heard, true, 'it is on until Element Call has it off');
    says(false, false);
    await mute;
    assert.equal(answered, 1);
    const unmute = doAsked('unmute', control).then(done);
    await settled();
    assert.equal(answered, 1);
    mock.timers.tick(3_000);
    await unmute;
    assert.equal(answered, 2);
  } finally {
    mock.timers.reset();
  }
});

test('the shell hears of no call before it is listened to', async () => {
  const told: string[] = [];
  const ongoing = new OngoingCall({
    set: async () => told.push('set'),
    end: async () => told.push('end'),
  });
  let hears = () => {};
  ongoing.waitFor(
    new Promise<void>((resolve) => {
      hears = resolve;
    })
  );
  ongoing.tell({
    account: '@ada:example.org',
    roomId: ROOM,
    name: 'Hall',
    direct: false,
    muted: false,
    camera: false,
    held: false,
    connected: false,
  });
  const settled = () =>
    new Promise((resolve) => {
      setTimeout(resolve);
    });
  await settled();
  assert.deepEqual(told, []);
  hears();
  await settled();
  assert.deepEqual(told, ['set']);
});
