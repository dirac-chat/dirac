import { createContext, useContext } from 'react';
import type { Move } from './arrange';
import type { Movable } from './useArranging';
import type { useDragging } from './useDragging';

/** What the rows and groups of the page can do. Its functions stay the same ones. */
export type PageActs = {
  /** The page's own space. */
  spaceId: string;
  /** Opens a room the account is in. */
  open: (roomId: string) => void;
  /** Joins through the servers its space names; settles once it is in it. */
  join: (parentId: string, roomId: string) => Promise<void>;
  suggest: (parentId: string, roomId: string, suggested: boolean) => Promise<void>;
  remove: (parentId: string, roomId: string) => Promise<void>;
  nameOf: (spaceId: string) => string;
  move: (move: Move, down: boolean) => void;
  step: (what: Movable, down: boolean) => Move | undefined;
  grab: ReturnType<typeof useDragging>['grab'];
};

const PageActsContext = createContext<PageActs | null>(null);
export const PageActsProvider = PageActsContext.Provider;

export const usePageActs = (): PageActs => {
  const acts = useContext(PageActsContext);
  if (!acts) throw new Error('No page of a space around it');
  return acts;
};
