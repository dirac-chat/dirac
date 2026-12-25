import test from 'node:test';
import assert from 'node:assert/strict';
import { CapturedDevice, CaptureAnswer, followFrameDevices } from './frameDevices';

type Answer = Partial<Record<CapturedDevice, CaptureAnswer>>;

const failure = (name: string) => Object.assign(new Error(name), { name });

/**
 * A frame whose devices fail as `failing` says, one failing for both, and each request of
 * which takes `takes` ms.
 */
const frame = (failing: Partial<Record<CapturedDevice, string>>, takes = 5) => {
  let time = 0;
  const asked: string[] = [];
  const answers: Answer[] = [];
  const mediaDevices = {
    getUserMedia: async (constraints?: MediaStreamConstraints) => {
      const wanted = (['audio', 'video'] as const).filter((device) => constraints?.[device]);
      asked.push(wanted.join('+'));
      time += takes;
      const name = wanted.map((device) => failing[device]).find(Boolean);
      if (name) throw failure(name);
      return { id: wanted.join('+'), getTracks: () => [] as unknown[] } as MediaStream;
    },
  };
  const follow = (
    asksNobody = false,
    allow: ((devices: CapturedDevice[]) => Promise<CapturedDevice[]>) | undefined = undefined
  ) =>
    followFrameDevices(
      mediaDevices as unknown as MediaDevices,
      (answer) => answers.push(answer),
      asksNobody,
      allow,
      () => time
    );
  return { mediaDevices, asked, answers, follow };
};
const BOTH = { audio: { echoCancellation: true }, video: true };

test('what is given is told', async () => {
  const { mediaDevices, asked, answers, follow } = frame({});
  follow();
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'audio+video');
  await mediaDevices.getUserMedia({ audio: true });
  assert.deepEqual(answers, [{ audio: 'given', video: 'given' }, { audio: 'given' }]);
  assert.deepEqual(asked, ['audio+video', 'audio']);
});

test('a refused camera does not take the microphone along', async () => {
  const { mediaDevices, asked, answers, follow } = frame({ video: 'NotAllowedError' });
  follow(true);
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'audio');
  assert.deepEqual(asked, ['audio+video', 'audio']);
  assert.deepEqual(answers, [{ audio: 'given', video: 'blocked' }]);
});

test('nor a refused microphone the camera', async () => {
  const { mediaDevices, asked, answers, follow } = frame({ audio: 'NotAllowedError' });
  follow(true);
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'video');
  assert.deepEqual(asked, ['audio+video', 'audio', 'video']);
  assert.deepEqual(answers, [{ audio: 'blocked', video: 'given' }]);
});

test('both refused fails as it did', async () => {
  const { mediaDevices, answers, follow } = frame({
    audio: 'NotAllowedError',
    video: 'NotAllowedError',
  });
  follow(true);
  await assert.rejects(mediaDevices.getUserMedia(BOTH), { name: 'NotAllowedError' });
  assert.deepEqual(answers, [{ audio: 'blocked', video: 'blocked' }]);
});

test('a browser asks the user no second question for what they refused', async () => {
  const answered = frame({ video: 'NotAllowedError' }, 2_000);
  answered.follow();
  await assert.rejects(answered.mediaDevices.getUserMedia(BOTH), { name: 'NotAllowedError' });
  assert.deepEqual(answered.asked, ['audio+video']);
  assert.deepEqual(answered.answers, [{ audio: 'blocked', video: 'blocked' }]);

  // Refused at once: decided before, and nobody was asked.
  const decided = frame({ video: 'NotAllowedError' });
  decided.follow();
  assert.equal((await decided.mediaDevices.getUserMedia(BOTH)).id, 'audio');
  assert.deepEqual(decided.answers, [{ audio: 'given', video: 'blocked' }]);
});

test('a device another program holds does not take the other along', async () => {
  const { mediaDevices, answers, follow } = frame({ video: 'NotReadableError' }, 2_000);
  follow();
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'audio');
  assert.deepEqual(answers, [{ audio: 'given', video: 'unavailable' }]);
});

test('a device that is not there is no refusal', async () => {
  const { mediaDevices, answers, follow } = frame({ video: 'NotFoundError' });
  follow();
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'audio');
  await assert.rejects(mediaDevices.getUserMedia({ video: true }), { name: 'NotFoundError' });
  assert.deepEqual(answers, [{ audio: 'given' }, {}]);
});

test('a chosen device that is gone is no answer: the call asks for another itself', async () => {
  const GONE = 'OverconstrainedError';
  const one = frame({ audio: GONE });
  one.follow(true);
  await assert.rejects(one.mediaDevices.getUserMedia({ audio: true }), { name: GONE });
  assert.deepEqual([one.asked, one.answers], [['audio'], []]);

  const both = frame({ video: GONE });
  both.follow(true);
  await assert.rejects(both.mediaDevices.getUserMedia(BOTH), { name: GONE });
  assert.deepEqual([both.asked, both.answers], [['audio+video'], []]);

  // Asked for alone after a refusal of both, of which alone the call then hears.
  const other = frame({ audio: 'NotAllowedError', video: GONE });
  other.follow(true);
  await assert.rejects(other.mediaDevices.getUserMedia(BOTH), { name: 'NotAllowedError' });
  assert.deepEqual(other.answers, [{ audio: 'blocked', video: 'unavailable' }]);
});

test('a frame without devices is left alone', () => {
  assert.doesNotThrow(() => followFrameDevices(undefined, () => undefined, true));
  assert.doesNotThrow(() => followFrameDevices({} as MediaDevices, () => undefined, true));
});

test('what the system does not allow is not asked for, and the other device alone is', async () => {
  const { mediaDevices, asked, answers, follow } = frame({});
  const wanted: string[] = [];
  follow(true, async (devices) => {
    wanted.push(devices.join('+'));
    return devices.filter((device) => device === 'audio');
  });
  assert.equal((await mediaDevices.getUserMedia(BOTH)).id, 'audio');
  await assert.rejects(mediaDevices.getUserMedia({ video: true }), { name: 'NotAllowedError' });
  assert.deepEqual(wanted, ['audio+video', 'video']);
  assert.deepEqual(asked, ['audio']);
  assert.deepEqual(answers, [{ audio: 'given', video: 'blocked' }, { video: 'blocked' }]);
});

test('an allowed device that another program holds is told as such beside a refused one', async () => {
  const { mediaDevices, answers, follow } = frame({ audio: 'NotReadableError' });
  follow(true, async () => ['audio']);
  await assert.rejects(mediaDevices.getUserMedia(BOTH), { name: 'NotReadableError' });
  assert.deepEqual(answers, [{ audio: 'unavailable', video: 'blocked' }]);
});

test('what the frame has is stopped at once, and the copies it made', async () => {
  const track = () => {
    const one = {
      kind: 'audio',
      readyState: 'live',
      stop: () => {
        one.readyState = 'ended';
      },
      clone: () => track(),
    };
    return one;
  };
  const given: ReturnType<typeof track>[] = [];
  const mediaDevices = {
    getUserMedia: async () => {
      const one = track();
      given.push(one);
      return { getTracks: () => [one] } as unknown as MediaStream;
    },
  };
  const devices = followFrameDevices(mediaDevices, () => undefined, true);
  await mediaDevices.getUserMedia();
  const copy = given[0].clone();
  const second = copy.clone();
  given[0].stop();
  assert.deepEqual([devices.has('audio'), devices.has('video')], [true, false]);
  assert.deepEqual(devices.stop(), ['audio']);
  assert.equal(devices.has('audio'), false);
  assert.deepEqual(devices.stop(), []);
  assert.deepEqual(
    [given[0], copy, second].map(({ readyState }) => readyState),
    ['ended', 'ended', 'ended']
  );
  await mediaDevices.getUserMedia();
  assert.equal(given[1].readyState, 'live', 'one asked for later is the next to be stopped');
  devices.stop();
  assert.equal(given[1].readyState, 'ended');
});
