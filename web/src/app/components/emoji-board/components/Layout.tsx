import React, { ReactNode } from 'react';
import { Box, Line } from 'folds';
import * as css from './styles.css';

type EmojiBoardLayoutProps = {
  /** The tabs and the search, over the list. */
  header: ReactNode;
  /** The column at the side. */
  sidebar: ReactNode;
  /** The list and the line under it. */
  children: ReactNode;
};
/** Where the parts of the board stand in it. */
export function EmojiBoardLayout({ header, sidebar, children }: EmojiBoardLayoutProps) {
  return (
    <>
      <div className={css.Main}>
        <div className={css.Header}>
          <Box direction="Column" gap="200">
            {header}
          </Box>
        </div>
        {children}
      </div>
      <Line variant="Surface" size="300" direction="Vertical" />
      <div className={css.Sidebar}>{sidebar}</div>
    </>
  );
}
