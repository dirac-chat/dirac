import { RectCords } from 'folds';
import { createContext, useContext, useEffect, useMemo, useState } from 'react';

type BoxOpened = () => () => void;
const FilterBoxContext = createContext<BoxOpened | undefined>(undefined);

/** Told of the boxes that open among the filters in it (`useFilterBoxes`). */
export const FilterBoxProvider = FilterBoxContext.Provider;

/** Where a filter's box is open, if it is; those around it know that it is. */
export const useBoxAnchor = () => {
  const [anchor, setAnchor] = useState<RectCords>();
  const opened = useContext(FilterBoxContext);
  const open = !!anchor;
  useEffect(() => (open ? opened?.() : undefined), [open, opened]);
  return [anchor, setAnchor] as const;
};

/** Whether a filter's box is open, and what `FilterBoxProvider` takes. */
export const useFilterBoxes = (): [boolean, BoxOpened] => {
  const [open, setOpen] = useState(0);
  const opened = useMemo<BoxOpened>(
    () => () => {
      setOpen((count) => count + 1);
      return () => setOpen((count) => count - 1);
    },
    []
  );
  return [open > 0, opened];
};
