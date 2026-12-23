import React, { ComponentProps, createContext, useContext } from 'react';
import { Link } from 'react-router-dom';
import classNames from 'classnames';
import { Text, as } from 'folds';
import { useIsMobileIndexRoute } from '../../hooks/useCloseMobileNavOnRoute';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import * as css from './styles.css';

/** A section of a list: a heading, and what stands under it. */
export function NavCategory({ className, ...props }: ComponentProps<'section'>) {
  return <section {...props} className={classNames(css.Category, className)} />;
}

export function NavCategoryHeader({ className, ...props }: ComponentProps<'header'>) {
  return <header {...props} className={classNames(css.CategoryHeader, className)} />;
}

const SelectedContext = createContext(false);

type NavItemProps = css.ItemVariants & {
  /** Whether something in it is unread. */
  highlight?: boolean;
};
/** A row of a list. `aria-selected` says whether what it leads to is open. */
export const NavItem = as<'div', NavItemProps>(
  ({ as: AsNavItem = 'div', variant, radii, highlight = false, className, ...props }, ref) => {
    const selected = props['aria-selected'] === true || props['aria-selected'] === 'true';
    return (
      <SelectedContext.Provider value={selected}>
        <AsNavItem
          data-highlight={highlight}
          {...props}
          className={classNames(css.Item({ variant, radii }), className)}
          ref={ref}
        />
      </SelectedContext.Provider>
    );
  }
);

/**
 * The link a row is. In the row of what is open, it says so. On a phone the
 * list also shows beside a page that is slid away: the next one takes its
 * place, so that Back still leads to the list.
 */
export function NavLink({ className, ...props }: ComponentProps<typeof Link>) {
  const selected = useContext(SelectedContext);
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const onList = useIsMobileIndexRoute();
  return (
    <Link
      replace={phone && !onList}
      aria-current={selected ? 'page' : undefined}
      {...props}
      className={classNames(css.Press, className)}
    />
  );
}

export function NavButton({ className, ...props }: ComponentProps<'button'>) {
  return <button type="button" {...props} className={classNames(css.Press, className)} />;
}

export function NavItemContent({ className, ...props }: ComponentProps<typeof Text>) {
  return <Text as="span" size="T300" {...props} className={classNames(css.Content, className)} />;
}

/** What stands in a row beside its link. */
export function NavItemOptions({ className, ...props }: ComponentProps<'span'>) {
  return <span {...props} className={classNames(css.Options, className)} />;
}
