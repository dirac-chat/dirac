import { useCallback, useState } from 'react';

// Whole hundredths: as many steps back as there end at exactly 1.
const stepped = (zoom: number, by: number): number => Math.round((zoom + by) * 100) / 100;

/**
 * How large something is shown, from 1. The last step in goes as far as `max`
 * allows, a step out that would lead below `min` is not made. `setZoom` takes
 * any number.
 */
export const useZoom = (step: number, min = 0.1, max = 5) => {
  const [zoom, setZoom] = useState(1);

  const zoomIn = useCallback(
    () => setZoom((now) => (now < max ? Math.min(stepped(now, step), max) : now)),
    [step, max]
  );
  const zoomOut = useCallback(
    () =>
      setZoom((now) => {
        const next = stepped(now, -step);
        return next < min ? now : next;
      }),
    [step, min]
  );

  return { zoom, setZoom, zoomIn, zoomOut };
};
