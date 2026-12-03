import React, { ComponentProps } from 'react';
import { Text, as } from 'folds';
import classNames from 'classnames';
import * as css from './styles.css';

// A div, not Text's paragraph: a nav item lays out avatars and badges in it.
export const NavItemContent = as<'div', ComponentProps<typeof Text>>(
  ({ className, ...props }, ref) => (
    <Text
      as="div"
      className={classNames(css.NavItemContent, className)}
      size="T300"
      {...props}
      ref={ref}
    />
  )
);
