import React, { ReactNode } from 'react';
import classNames from 'classnames';
import { Icon, IconSrc, MenuItem, Text, as } from 'folds';
import * as css from './styles.css';

type ItemProps = {
  icon: IconSrc;
  children: ReactNode;
  variant?: 'Critical' | 'Secondary';
};

/** One line of a menu, with its icon at the end. */
export const Item = as<'button', ItemProps>(
  ({ icon, children, variant, className, ...props }, ref) => (
    <MenuItem
      size="300"
      radii="300"
      variant={variant ?? 'Surface'}
      fill={variant ? 'None' : 'Soft'}
      after={<Icon src={icon} size="100" />}
      {...props}
      className={classNames(variant === 'Critical' && css.CriticalItem, className)}
      ref={ref}
    >
      <Text as="span" size="T300" align="Left" truncate style={{ flexGrow: 1 }}>
        {children}
      </Text>
    </MenuItem>
  )
);
