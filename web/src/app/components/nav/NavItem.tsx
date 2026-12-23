import classNames from 'classnames';
import React, { ComponentProps, createContext, forwardRef, useContext } from 'react';
import { Link } from 'react-router-dom';
import { as } from 'folds';
import * as css from './styles.css';

/** Whether the item is the one open, for the link or button in it that says so. */
const NavItemOpen = createContext(false);

export const NavItem = as<
  'div',
  {
    highlight?: boolean;
  } & css.RoomSelectorVariants
>(({ as: AsNavItem = 'div', className, highlight, variant, radii, children, ...props }, ref) => (
  <AsNavItem
    className={classNames(css.NavItem({ variant, radii }), className)}
    data-highlight={highlight}
    {...props}
    ref={ref}
  >
    <NavItemOpen.Provider value={props['aria-selected'] === true}>{children}</NavItemOpen.Provider>
  </AsNavItem>
));

export const NavLink = forwardRef<HTMLAnchorElement, ComponentProps<typeof Link>>(
  ({ className, ...props }, ref) => (
    <Link
      className={classNames(css.NavLink, className)}
      aria-current={useContext(NavItemOpen) ? 'page' : undefined}
      {...props}
      ref={ref}
    />
  )
);

export const NavButton = as<'button'>(
  ({ as: AsNavButton = 'button', className, ...props }, ref) => (
    <AsNavButton
      className={classNames(css.NavLink, className)}
      aria-current={useContext(NavItemOpen) ? 'true' : undefined}
      {...props}
      ref={ref}
    />
  )
);
