import { createContext, useContext } from 'react';
import { NavToActivePathAtom } from '../navToActivePath';

const NavToActivePathAtomContext = createContext<NavToActivePathAtom | null>(null);
export const NavToActivePathProvider = NavToActivePathAtomContext.Provider;

export const useNavToActivePathAtom = (): NavToActivePathAtom => {
  const pathsAtom = useContext(NavToActivePathAtomContext);
  if (!pathsAtom) throw new Error('NavToActivePathAtom is not provided!');
  return pathsAtom;
};
