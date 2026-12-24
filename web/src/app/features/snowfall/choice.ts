export const SNOWFALL_KEY = 'dirac-snowfall';

type World = {
  storage: () => Pick<Storage, 'getItem' | 'setItem'>;
  /** Is told of a key another window or tab wrote, or of null for all. */
  onStored: (run: (key: string | null) => void) => void;
};

/** Whether snow falls on this device, with the Christmas theme: on for who has not chosen. */
export const createChoice = ({ storage, onStored }: World) => {
  const listeners = new Set<() => void>();
  // What was chosen where nothing can be stored, for as long as this page is open.
  let unstored: boolean | undefined;
  const read = (): boolean => {
    if (unstored !== undefined) return unstored;
    try {
      return storage().getItem(SNOWFALL_KEY) !== 'off';
    } catch {
      return true;
    }
  };
  let falls = read();
  const look = () => {
    const next = read();
    if (next === falls) return;
    falls = next;
    listeners.forEach((listener) => listener());
  };
  onStored((key) => {
    if (key === SNOWFALL_KEY || key === null) look();
  });
  return {
    get: () => falls,
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    turn: (on: boolean) => {
      try {
        storage().setItem(SNOWFALL_KEY, on ? 'on' : 'off');
        unstored = undefined;
      } catch {
        unstored = on;
      }
      look();
    },
  };
};
