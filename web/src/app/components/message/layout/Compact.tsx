import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import * as css from './layout.css';

/** Time and name in a narrow column, the words beside it. */
export const CompactLayout = as<'div', { before?: ReactNode }>(
  ({ as: Base = 'div', className, before, children, ...props }, ref) => (
    <Base className={classNames(css.Compact, className)} {...props} ref={ref}>
      <div className={css.CompactBefore}>{before}</div>
      <div className={css.Content}>{children}</div>
    </Base>
  )
);
