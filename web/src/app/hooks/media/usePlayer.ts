import { useCallback, useEffect, useRef, useState } from 'react';
import { playAlone } from './playAlone';

/** `HTMLMediaElement.HAVE_METADATA`. */
const HAVE_METADATA = 1;

type Heard = {
  playing: boolean;
  /** In seconds. */
  position: number;
  volume: number;
  muted: boolean;
};

const EVENTS = [
  'play',
  'pause',
  'ended',
  'timeupdate',
  'seeking',
  'durationchange',
  'volumechange',
  'emptied',
];

/**
 * What an element plays, and the means to change it. It can be told where to
 * start before it has a file. `told` is how long the file is said to be, in
 * seconds, which holds until the element knows better: of a recording it often
 * never does, and the length then grows with what was played.
 */
export const usePlayer = (element: HTMLMediaElement | null, told: number) => {
  const [heard, setHeard] = useState<Heard>({
    playing: false,
    position: 0,
    volume: 1,
    muted: false,
  });
  const [known, setKnown] = useState<number>();
  const [furthest, setFurthest] = useState(0);
  /** Where to start once there is a file. */
  const start = useRef(0);

  useEffect(() => {
    if (!element) return undefined;
    const look = (evt: Event) => {
      const loaded = element.readyState >= HAVE_METADATA;
      if (evt.type === 'play' || evt.type === 'volumechange') playAlone(element);
      const { duration, currentTime, volume, muted } = element;
      setKnown(loaded && duration < Infinity ? duration : undefined);
      setFurthest((last) => (loaded ? Math.max(last, currentTime) : 0));
      setHeard({
        playing: !element.paused && !element.ended,
        position: loaded ? currentTime : start.current,
        volume,
        muted,
      });
    };
    const begin = (evt: Event) => {
      // eslint-disable-next-line no-param-reassign
      if (start.current > 0) element.currentTime = start.current;
      start.current = 0;
      look(evt);
    };
    element.addEventListener('loadedmetadata', begin);
    EVENTS.forEach((type) => element.addEventListener(type, look));
    return () => {
      element.removeEventListener('loadedmetadata', begin);
      EVENTS.forEach((type) => element.removeEventListener(type, look));
      // One taken out of the page is heard no more.
      element.pause();
    };
  }, [element]);

  const seek = useCallback(
    (position: number) => {
      if (!element) return;
      // eslint-disable-next-line no-param-reassign
      if (element.readyState >= HAVE_METADATA) element.currentTime = position;
      else start.current = position;
      setHeard((last) => ({ ...last, position }));
    },
    [element]
  );

  const setVolume = useCallback(
    (volume: number) => {
      if (!element) return;
      Object.assign(element, { volume, muted: false });
    },
    [element]
  );

  const setMuted = useCallback(
    (muted: boolean) => {
      if (element) Object.assign(element, { muted });
    },
    [element]
  );

  return {
    ...heard,
    length: known ?? Math.max(told, furthest),
    seek,
    setVolume,
    setMuted,
  };
};

export type Player = ReturnType<typeof usePlayer>;
