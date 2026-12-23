import { RefObject, createContext, useContext, useLayoutEffect, useRef } from 'react';

const HostContext = createContext<RefObject<boolean> | undefined>(undefined);

/**
 * Whether the search that the filters belong to is still on the page: what
 * is ticked in a box counts when the box goes, but not when all of it goes.
 */
export const useSearchHost = () => useContext(HostContext);

/** Hands the filters inside of it what `useHostingSearch` gives. */
export const SearchHostProvider = HostContext.Provider;

/** For a search that has filters in it: whether it is on the page. */
export const useHostingSearch = (): RefObject<boolean> => {
  const here = useRef(true);
  // Taken off the page, it hears of it before anything inside of it does.
  useLayoutEffect(() => {
    here.current = true;
    return () => {
      here.current = false;
    };
  }, []);
  return here;
};
