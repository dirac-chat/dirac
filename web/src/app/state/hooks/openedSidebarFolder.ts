import { createContext, useContext } from 'react';
import type { OpenedSidebarFolderAtom } from '../openedSidebarFolder';

const OpenedSidebarFolderContext = createContext<OpenedSidebarFolderAtom | undefined>(undefined);
export const OpenedSidebarFolderProvider = OpenedSidebarFolderContext.Provider;

export const useOpenedSidebarFolderAtom = (): OpenedSidebarFolderAtom => {
  const openedFolders = useContext(OpenedSidebarFolderContext);
  if (!openedFolders) throw new Error('No OpenedSidebarFolderProvider above');
  return openedFolders;
};
