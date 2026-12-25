/** What a call captures of the user, as `getUserMedia` names it. */
export type CapturedDevice = 'audio' | 'video';

/**
 * What a request came to for a device: it was given, the user or the system does not allow it,
 * or it cannot be used, as when another program holds it.
 */
export type CaptureAnswer = 'given' | 'blocked' | 'unavailable';

const DEVICES: readonly CapturedDevice[] = ['audio', 'video'];

/**
 * A refusal that comes sooner than this is nobody's answer: what the user or the system decided
 * before is applied, and no question was shown.
 */
const UNASKED_MS = 300;

const errorName = (error: unknown): string =>
  typeof error === 'object' && error !== null && 'name' in error ? String(error.name) : '';

/** No device fits the request, as when a chosen one was unplugged: it says nothing of the others. */
const asksForAnother = (error: unknown): boolean => errorName(error) === 'OverconstrainedError';

const answerTo = (error: unknown): CaptureAnswer =>
  ['NotAllowedError', 'SecurityError'].includes(errorName(error)) ? 'blocked' : 'unavailable';

/**
 * Follows what the frame of a call is given when it asks for the microphone and the camera.
 *
 * Element Call goes on showing a device as on that it was refused, so `onAnswer` tells, after
 * each request, what it came to for each device. Of a device that is not there it tells nothing:
 * Element Call sees that by itself, and switches it on again when it is back. Nor of a chosen one
 * that is gone: the call then asks for any other itself, and that request is the one that counts.
 *
 * It asks for both at once when a call starts with both, and gets neither if one of them is
 * refused: the microphone would be silent for want of a camera. The other is then asked for
 * alone, but not after a question the user just answered, which would be a second one about the
 * same: only where a page's requests raise none (`asksNobody`: in the app, whose shell answers),
 * or where the refusal came at once.
 */
export const followFrameDevices = (
  mediaDevices: Pick<MediaDevices, 'getUserMedia'> | undefined,
  onAnswer: (answer: Partial<Record<CapturedDevice, CaptureAnswer>>) => void,
  asksNobody: boolean,
  now: () => number = () => performance.now()
): void => {
  const ask = mediaDevices?.getUserMedia;
  if (!mediaDevices || typeof ask !== 'function') return;

  // eslint-disable-next-line no-param-reassign
  mediaDevices.getUserMedia = async function getUserMedia(
    this: unknown,
    constraints?: MediaStreamConstraints
  ) {
    const askFor = (one?: MediaStreamConstraints) => ask.call(this ?? mediaDevices, one);
    const wanted = DEVICES.filter((device) => constraints?.[device]);
    const askedAt = now();
    try {
      const stream = await askFor(constraints);
      onAnswer(Object.fromEntries(wanted.map((device) => [device, 'given'])));
      return stream;
    } catch (error) {
      if (asksForAnother(error)) throw error;
      const errors = new Map<CapturedDevice, unknown>(wanted.map((device) => [device, error]));
      const mayAskAlone =
        wanted.length > 1 &&
        (asksNobody || answerTo(error) !== 'blocked' || now() - askedAt < UNASKED_MS);
      const alone = async (device: CapturedDevice): Promise<MediaStream | undefined> => {
        if (!mayAskAlone) return undefined;
        try {
          const stream = await askFor({ [device]: constraints?.[device] });
          errors.delete(device);
          return stream;
        } catch (reason) {
          errors.set(device, reason);
          return undefined;
        }
      };
      // One after the other, and the second only if the first is not to be had either: with
      // the microphone given, it is the camera that both were refused for.
      const given = (await alone('audio')) ?? (await alone('video'));
      onAnswer(
        Object.fromEntries(
          wanted
            .filter((device) => {
              const reason = errors.get(device);
              return errorName(reason) !== 'NotFoundError' && !asksForAnother(reason);
            })
            .map((device) => [device, errors.has(device) ? answerTo(errors.get(device)) : 'given'])
        )
      );
      if (given) return given;
      throw error;
    }
  };
};
