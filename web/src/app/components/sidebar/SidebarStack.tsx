import React, { ComponentProps } from 'react';
import classNames from 'classnames';
import * as css from './Sidebar.css';

/** Tiles under each other. */
export function SidebarStack({ className, ...props }: ComponentProps<'div'>) {
  return <div className={classNames(css.SidebarStack, className)} {...props} />;
}
