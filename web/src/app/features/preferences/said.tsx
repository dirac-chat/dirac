import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useEffect,
  useState,
} from 'react';
import { Announced } from '../../components/Announced';
import { Spoken } from '../../styles/Text.css';

/** For how long the words stand there for a screen reader to come to. */
const STANDS_MS = 5000;

const SayContext = createContext<(words: string) => void>(() => undefined);

/**
 * Has a screen reader say something that shows on the page by itself, as the
 * button "Save" that goes. Says nothing outside a page of the settings.
 */
export const useSay = () => useContext(SayContext);

/** What the pages in it say, and where a screen reader finds it. */
export function Saying({ children }: { children: (said: ReactNode) => ReactNode }) {
  const [said, setSaid] = useState<{ words: string; times: number }>();
  const say = useCallback(
    (words: string) => setSaid((last) => ({ words, times: (last?.times ?? 0) + 1 })),
    []
  );
  useEffect(() => {
    if (!said) return undefined;
    const timer = setTimeout(() => setSaid(undefined), STANDS_MS);
    return () => clearTimeout(timer);
  }, [said]);
  return (
    <SayContext.Provider value={say}>
      {children(
        <Announced>
          {said && (
            // The same words again are new ones.
            <span key={said.times} className={Spoken}>
              {said.words}
            </span>
          )}
        </Announced>
      )}
    </SayContext.Provider>
  );
}
