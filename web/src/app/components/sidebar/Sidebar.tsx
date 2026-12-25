import React, { ReactNode } from 'react';
import * as css from './Sidebar.css';

/** The column at the left edge of the window. */
export function Sidebar({ children }: { children: ReactNode }) {
  return <div className={css.Sidebar}>{children}</div>;
}
