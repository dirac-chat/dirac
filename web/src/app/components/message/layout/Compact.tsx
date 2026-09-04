import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { Box, as } from 'folds';
import * as css from './layout.css';

type CompactLayoutProps = {
  before?: ReactNode;
};

export const CompactLayout = as<'div', CompactLayoutProps>(
  ({ before, children, className, ...props }, ref) => (
    // No avatar and no overhanging decoration in this layout, so the whole
    // row can take paint containment safely (see layout.css.ts).
    <Box gap="200" className={classNames(css.RowContentContain, className)} {...props} ref={ref}>
      <Box className={css.CompactHeader} gap="200" shrink="No">
        {before}
      </Box>
      {children}
    </Box>
  )
);
