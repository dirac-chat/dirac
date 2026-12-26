import React from 'react';
import classNames from 'classnames';
import { ContainerColor as Role, as } from 'folds';
import { ContainerColor } from '../../../styles/ContainerColor.css';
import * as css from './LinePlaceholder.css';

/** The place of a line that is still to come. */
export const LinePlaceholder = as<'div', { variant?: Role }>(
  ({ as: Base = 'div', className, variant = 'SurfaceVariant', ...props }, ref) => (
    <Base
      className={classNames(ContainerColor({ variant }), css.Line, className)}
      {...props}
      ref={ref}
    />
  )
);
