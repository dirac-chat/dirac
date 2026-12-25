import { Provider, createContext, useContext } from 'react';

/** What a part of the page is given from above: who gives it, and the hook that takes it. */
export const provided = <T>(name: string): [give: Provider<T | undefined>, take: () => T] => {
  const Given = createContext<T | undefined>(undefined);
  const useGiven = (): T => {
    const given = useContext(Given);
    if (given === undefined) throw new Error(`Nothing provides ${name} here`);
    return given;
  };
  return [Given.Provider, useGiven];
};
