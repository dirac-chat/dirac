import { useState } from 'react';

/**
 * The message the room is open at, as its address says it. Once the address
 * names none any more (the room went to its newest), it is still the last one.
 */
export const useOpenedRow = (openedAt: string | undefined): string | undefined => {
  const [last, setLast] = useState(openedAt);
  if (openedAt && openedAt !== last) setLast(openedAt);
  return openedAt ?? last;
};
