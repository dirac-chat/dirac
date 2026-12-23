import { useEffect, useRef, useState } from 'react';
import { useCommand } from '../../../backend/hooks';
import { isAddressTaken } from './create';

/** How long typing pauses before the homeserver is asked. */
const PAUSE_MS = 500;

/** Whether an address is taken already. It is asked for once, after typing paused. */
export const useAddressTaken = (address: string | undefined): boolean => {
  const command = useCommand();
  const answers = useRef(new Map<string, boolean | undefined>());
  const [, setAnswered] = useState(0);
  useEffect(() => {
    if (!address || answers.current.has(address)) return undefined;
    const timer = window.setTimeout(async () => {
      const known = answers.current;
      known.set(address, undefined);
      const taken = await isAddressTaken(command, address);
      known.set(address, taken);
      setAnswered((count) => count + 1);
    }, PAUSE_MS);
    return () => window.clearTimeout(timer);
  }, [address, command]);
  return !!address && answers.current.get(address) === true;
};
