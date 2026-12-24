import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useId,
  useLayoutEffect,
  useMemo,
  useState,
} from 'react';

type UnderWay = {
  /** The ways of the page with a sign-in on its way. */
  ways: readonly string[];
  tell: (way: string, underWay: boolean) => void;
};

const UnderWayContext = createContext<UnderWay | undefined>(undefined);

/** Around the ways in that one page offers: one of them at a time. */
export function SignInUnderWayProvider({ children }: { children: ReactNode }) {
  const [ways, setWays] = useState<readonly string[]>([]);
  const tell = useCallback(
    (way: string, underWay: boolean) =>
      setWays((before) => {
        if (before.includes(way) === underWay) return before;
        return underWay ? [...before, way] : before.filter((one) => one !== way);
      }),
    []
  );
  const value = useMemo(() => ({ ways, tell }), [ways, tell]);
  return <UnderWayContext.Provider value={value}>{children}</UnderWayContext.Provider>;
}

/**
 * For a way in: tells the page's others whether a sign-in of its own is on
 * its way (`mine`), and says whether one of theirs is. It starts none then.
 */
export const useSignInUnderWay = (mine = false): boolean => {
  const way = useId();
  const page = useContext(UnderWayContext);
  const tell = page?.tell;
  useLayoutEffect(() => {
    if (!mine) return undefined;
    tell?.(way, true);
    return () => tell?.(way, false);
  }, [way, mine, tell]);
  return page?.ways.some((one) => one !== way) ?? false;
};
