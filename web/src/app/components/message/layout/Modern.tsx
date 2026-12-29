import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { as } from 'folds';
import * as css from './layout.css';

/** The picture at the left, all else beside it. */
export const ModernLayout = as<'div', { before?: ReactNode }>(
  ({ as: Base = 'div', className, before, children, ...props }, ref) => (
    <Base className={classNames(css.Modern, className)} {...props} ref={ref}>
      <div className={css.ModernBefore}>{before}</div>
      <div className={css.Content}>{children}</div>
    </Base>
  )
);
