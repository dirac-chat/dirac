import React, { HTMLAttributes } from 'react';
import classNames from 'classnames';
// eslint-disable-next-line no-restricted-imports
import { OverlayCenter as FoldsOverlayCenter } from 'folds';
import * as css from './OverlayCenter.css';

/**
 * Centers what an `Overlay` shows, clear of the system bars and the display
 * cutout. Every overlay uses this one, never Folds' own, which knows nothing
 * of them and drew dialogs under the status bar.
 */
export function OverlayCenter({ className, ...props }: HTMLAttributes<HTMLDivElement>) {
  return <FoldsOverlayCenter className={classNames(css.OverlayCenterSafe, className)} {...props} />;
}
