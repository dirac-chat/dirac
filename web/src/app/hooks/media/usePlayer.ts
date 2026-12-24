import { useCallback, useEffect, useRef, useState } from 'react';
import { useThrottle } from '../useThrottle';
import { playAlone } from './playAlone';
import { letGoOfPlayer } from './usePlayableFile';

/** `HTMLMediaElement.HAVE_METADATA`. */
const HAVE_METADATA = 1;

/** What changes at a press, and is told at once. */
type Heard = {
  playing: boolean;
  /** Its file is being read, and there is nothing of it to hear yet. */
  reading: boolean;
  volume: number;
  muted: boolean;
};

/** Where it is, and how long it is as far as that is known, in seconds. */
type Time = { position: number; length: number };

/** The time is told this often, so that a sound does not draw the page over and over. */
const TIME_TOLD = { wait: 500 };

const TIMED = ['timeupdate', 'loadedmetadata', 'ended'];
const READING = ['loadstart'];
const READ = ['loadeddata', 'stalled', 'suspend', 'error'];
const HEARD = ['play', 'playing', 'pause', 'volumechange'];

/** Without the dust that some browsers leave on a tenth. */
const tidy = (value: number) => Number(value.toFixed(2));

/**
 * What an element plays, and the means to change it. It can be told where to
 * start before it has a file. `told` is how long the file is said to be, in
 * seconds, which holds until the element knows better: of a recording it often
 * never does, and the length then grows with what was played.
 */
export const usePlayer = (element: HTMLMediaElement | null, told: number) => {
  const [heard, setHeard] = useState<Heard>({
    playing: false,
    reading: false,
    volume: 1,
    muted: false,
  });
  const [time, setTime] = useState<Time>({ position: 0, length: told });
  /** Where to start once there is a file. */
  const start = useRef(0);

  const tellTime = useThrottle(
    useCallback(({ duration, currentTime }: HTMLMediaElement) => {
      setTime(({ length }) => ({
        position: currentTime,
        length: Number.isFinite(duration) ? duration : Math.max(length, currentTime),
      }));
    }, []),
    TIME_TOLD
  );

  useEffect(() => {
    if (!element) return undefined;
    const begin = () => {
      // eslint-disable-next-line no-param-reassign
      if (start.current > 0) element.currentTime = start.current;
      start.current = 0;
    };
    const look = ({ type }: Event) => {
      if (TIMED.includes(type)) {
        tellTime(element);
        return;
      }
      if (type === 'play' || type === 'volumechange') playAlone(element);
      const { paused, volume, muted } = element;
      setHeard(({ reading }) => ({
        playing: !paused,
        reading: READING.includes(type) || (reading && !READ.includes(type)),
        volume: tidy(volume),
        muted,
      }));
    };
    const events = [...TIMED, ...READING, ...READ, ...HEARD];
    element.addEventListener('loadedmetadata', begin);
    events.forEach((type) => element.addEventListener(type, look));
    return () => {
      element.removeEventListener('loadedmetadata', begin);
      events.forEach((type) => element.removeEventListener(type, look));
      // One taken out of the page is heard no more.
      letGoOfPlayer(element);
    };
  }, [element, tellTime]);

  const seek = useCallback(
    (position: number) => {
      if (!element) return;
      // eslint-disable-next-line no-param-reassign
      if (element.readyState >= HAVE_METADATA) element.currentTime = position;
      else start.current = position;
      setTime((last) => ({ ...last, position }));
    },
    [element]
  );

  const setVolume = useCallback(
    (volume: number) => {
      if (element) Object.assign(element, { volume });
    },
    [element]
  );

  const setMuted = useCallback(
    (muted: boolean) => {
      if (element) Object.assign(element, { muted });
    },
    [element]
  );

  return { ...heard, ...time, seek, setVolume, setMuted };
};

export type Player = ReturnType<typeof usePlayer>;
