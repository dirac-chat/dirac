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

/** Starts ringing; the result stops it. Silent where Web Audio is missing. */
export const startRingtone = (): (() => void) => {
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
    TONES.forEach(({ frequency, start, length }) => {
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
 * The tone of one ring, on while `on` says so: started when it turns on,
 * stopped at once when it turns off (notification sounds turned off while it
 * plays), and started again if it turns on again while the ring lasts.
 */
export const ringToneSwitch = (start: () => () => void = startRingtone) => {
  let stop: (() => void) | undefined;
  return {
    set(on: boolean) {
      if (on && !stop) stop = start();
      if (!on && stop) {
        stop();
        stop = undefined;
      }
    },
  };
};
