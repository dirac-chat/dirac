import { RefObject, useEffect, useState } from 'react';
import { itemKey, rowRefOf } from './rowKeys';

/**
 * The key (`itemKey`) of the row in `contentRef` that plays something to be
 * heard, if one does. What plays muted (a short film that starts by itself)
 * does not count.
 */
export const usePlayingRow = (contentRef: RefObject<HTMLElement | null>): string | undefined => {
  const [playingId, setPlayingId] = useState<string>();
  useEffect(() => {
    const content = contentRef.current;
    if (!content) return undefined;
    // These events do not bubble.
    const events = ['play', 'pause', 'ended', 'volumechange'];
    const onChange = ({ target }: Event) => {
      if (!(target instanceof HTMLMediaElement)) return;
      const row = target.closest<HTMLElement>('[data-item-id]');
      const id = row ? itemKey(rowRefOf(row)) : undefined;
      if (!target.paused && !target.muted) setPlayingId(id);
      else setPlayingId((playing) => (playing === id ? undefined : playing));
    };
    events.forEach((event) => content.addEventListener(event, onChange, true));
    return () => events.forEach((event) => content.removeEventListener(event, onChange, true));
  }, [contentRef]);
  return playingId;
};
