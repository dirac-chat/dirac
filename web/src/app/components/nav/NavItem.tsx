import classNames from 'classnames';
import React, { ComponentProps, createContext, forwardRef, useContext } from 'react';
import { Link } from 'react-router-dom';
import { as } from 'folds';
import * as css from './styles.css';

/** Whether the row is the chosen one: its link or button says so. */
const ChosenContext = createContext(false);
const useCurrent = () => (useContext(ChosenContext) ? 'page' : undefined);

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
    <ChosenContext.Provider value={props['aria-selected'] === true}>
      {children}
    </ChosenContext.Provider>
  </AsNavItem>
));

export const NavLink = forwardRef<HTMLAnchorElement, ComponentProps<typeof Link>>(
  ({ className, ...props }, ref) => (
    <Link
      className={classNames(css.NavLink, className)}
      aria-current={useCurrent()}
      {...props}
      ref={ref}
    />
  )
);

export const NavButton = as<'button'>(
  ({ as: AsNavButton = 'button', className, ...props }, ref) => (
    <AsNavButton
      className={classNames(css.NavLink, className)}
      aria-current={useCurrent()}
      {...props}
      ref={ref}
    />
  )
);
