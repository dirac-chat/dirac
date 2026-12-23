import { createContext, useContext } from 'react';
import { ClosedNavCategoriesAtom } from '../closedNavCategories';

const ClosedNavCategoriesAtomContext = createContext<ClosedNavCategoriesAtom | null>(null);
export const ClosedNavCategoriesProvider = ClosedNavCategoriesAtomContext.Provider;

export const useClosedNavCategoriesAtom = (): ClosedNavCategoriesAtom => {
  const closedAtom = useContext(ClosedNavCategoriesAtomContext);
  if (!closedAtom) throw new Error('ClosedNavCategoriesAtom is not provided!');
  return closedAtom;
};
