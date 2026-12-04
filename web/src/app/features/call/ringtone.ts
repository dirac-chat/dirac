/**
 * The sound of a call that rings: two soft tones, twice, then a pause, again
 * and again until stopped. Made with Web Audio, so no file is needed.
 */

/** One round: the tones' pitch, start and length in seconds, then the pause. */
const TONES = [
  { frequency: 660, start: 0, length: 0.35 },
  { frequency: 880, start: 0.4, length: 0.35 },
  { frequency: 660, start: 1, length: 0.35 },
  { frequency: 880, start: 1.4, length: 0.35 },
];
const ROUND_SECONDS = 3.5;
const VOLUME = 0.18;

type AudioContextClass = typeof AudioContext;

/**
 * The tones of a round that end within `left` seconds: none is scheduled to
 * sound past the ring's end.
 */
export const tonesWithin = (left: number) =>
  TONES.filter(({ start, length }) => start + length <= left);

/**
 * Starts ringing until `until` (milliseconds since the epoch) at most; the
 * result stops it sooner. Silent where Web Audio is missing.
 */
export const startRingtone = (until = Infinity): (() => void) => {
  const Context: AudioContextClass | undefined =
    typeof window === 'undefined'
      ? undefined
      : window.AudioContext ??
        (window as unknown as { webkitAudioContext?: AudioContextClass }).webkitAudioContext;
  if (!Context) return () => undefined;

  let context: AudioContext;
  try {
    context = new Context();
  } catch {
    return () => undefined;
  }

  const round = () => {
    const now = context.currentTime;
    tonesWithin((until - Date.now()) / 1000).forEach(({ frequency, start, length }) => {
      const oscillator = context.createOscillator();
      const gain = context.createGain();
      oscillator.type = 'sine';
      oscillator.frequency.value = frequency;
      // A short fade in and out, so the tones do not click.
      gain.gain.setValueAtTime(0, now + start);
      gain.gain.linearRampToValueAtTime(VOLUME, now + start + 0.03);
      gain.gain.setValueAtTime(VOLUME, now + start + length - 0.05);
      gain.gain.linearRampToValueAtTime(0, now + start + length);
      oscillator.connect(gain).connect(context.destination);
      oscillator.start(now + start);
      oscillator.stop(now + start + length);
    });
  };

  // A browser keeps the sound of a page no one has touched yet suspended:
  // it is asked to play, and plays from the next touch or key on.
  const resume = () => {
    if (context.state === 'suspended') context.resume().catch(() => undefined);
  };
  const gestures = ['pointerdown', 'keydown'] as const;
  resume();
  gestures.forEach((gesture) => window.addEventListener(gesture, resume, true));

  round();
  const timer = window.setInterval(round, ROUND_SECONDS * 1000);
  return () => {
    window.clearInterval(timer);
    gestures.forEach((gesture) => window.removeEventListener(gesture, resume, true));
    context.close().catch(() => undefined);
  };
};

/**
 * The tone of one ring, on while `on` says so and the ring lasts: started
 * when it turns on, stopped at once when it turns off (notification sounds
 * turned off while it plays) and at `until` (milliseconds since the epoch)
 * by its own timer, and started again if it turns on again before then.
 */
export const ringToneSwitch = (
  start: (until: number) => () => void = startRingtone,
  until = Infinity
) => {
  let stop: (() => void) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const off = () => {
    if (timer !== undefined) clearTimeout(timer);
    timer = undefined;
    stop?.();
    stop = undefined;
  };
  return {
    set(on: boolean) {
      if (!on) {
        off();
        return;
      }
      if (stop || Date.now() >= until) return;
      stop = start(until);
      if (Number.isFinite(until)) timer = setTimeout(off, until - Date.now());
    },
  };
};
