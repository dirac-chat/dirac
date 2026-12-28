import React, { ReactNode } from 'react';
import { useRoomScale } from '../../../hooks/useRoomScale';
import { useRoomWidth } from '../side-search/sideSearch';
import * as css from './beside.css';

/**
 * What stands beside the timeline of its own (the results of a search, the
 * chat of a call) while the mentions or pins are in its place: out of sight,
 * but at the size it has, so that it is there again as it was, unasked.
 */
export function UnderBeside({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  const roomWidth = useRoomWidth() * useRoomScale();
  return (
    <div className={hidden ? css.Under : css.Shown} inert={hidden}>
      <div className={hidden ? css.UnderRoom : css.Shown} style={{ width: roomWidth }}>
        {children}
      </div>
    </div>
  );
}
