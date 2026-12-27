import { useCallback, useState } from 'react';

/**
 * State of what is open in one room: in another room it is not, from the
 * first moment on, and neither when one comes back.
 */
export const useInRoom = <T>(roomId: string): [T | undefined, (value: T | undefined) => void] => {
  const [open, setOpen] = useState<{ roomId: string; value: T }>();
  if (open && open.roomId !== roomId) setOpen(undefined);
  const set = useCallback(
    (value: T | undefined) => setOpen(value === undefined ? undefined : { roomId, value }),
    [roomId]
  );
  return [open?.roomId === roomId ? open.value : undefined, set];
};
