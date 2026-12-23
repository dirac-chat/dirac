import React from 'react';
import classNames from 'classnames';
import { DefaultReset, as } from 'folds';
import type { VirtualItem } from '@tanstack/react-virtual';

type VirtualTileProps = {
  virtualItem: VirtualItem;
};
/** A row of a virtual list, at its place in the list's positioned element. */
export const VirtualTile = as<'div', VirtualTileProps>(
  ({ as: AsVirtualTile = 'div', virtualItem, className, style, ...props }, ref) => (
    <AsVirtualTile
      // Tells the virtualizer which row it measures.
      data-index={virtualItem.index}
      className={classNames(DefaultReset, className)}
      style={{ position: 'absolute', top: virtualItem.start, left: 0, width: '100%', ...style }}
      data-key={virtualItem.key}
      {...props}
      ref={ref}
    />
  )
);
