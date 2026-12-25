import React, { ReactNode, RefCallback } from 'react';
import classNames from 'classnames';
import { Text, Tooltip, TooltipProvider, as, toRem } from 'folds';
import { usePointerInput } from '../../hooks/usePointerInput';
import * as css from './Sidebar.css';

type SidebarItemProps = {
  /** What it leads to is open. */
  active?: boolean;
};

/** One tile of the rail: what is in it, and the bar beside it. */
export const SidebarItem = as<'div', SidebarItemProps>(
  ({ as: AsItem = 'div', active, className, children, ...props }, ref) => (
    <AsItem
      ref={ref}
      className={classNames(css.SidebarItem, className)}
      data-selected={!!active}
      aria-current={active || undefined}
      {...props}
    >
      {children}
      <span className={css.SidebarItemBar} aria-hidden />
    </AsItem>
  )
);

type SidebarItemTooltipProps = {
  tooltip?: ReactNode;
  children: (triggerRef: RefCallback<HTMLElement | SVGElement>) => ReactNode;
};

/** The name of a tile, beside it while the pointer rests on it. A finger leaves none behind. */
export function SidebarItemTooltip({ tooltip, children }: SidebarItemTooltipProps) {
  const touch = usePointerInput() === 'touch';
  return (
    <TooltipProvider
      position="Right"
      delay={400}
      // An empty one is not read out either.
      style={tooltip && !touch ? undefined : { display: 'none' }}
      tooltip={
        tooltip &&
        !touch && (
          <Tooltip style={{ maxWidth: toRem(280) }}>
            <Text size="H5">{tooltip}</Text>
          </Tooltip>
        )
      }
    >
      {children}
    </TooltipProvider>
  );
}

/** What is unread in a tile, on its corner: a count, or a dot. */
export function SidebarItemBadge({
  hasCount,
  children,
}: {
  hasCount: boolean;
  children: ReactNode;
}) {
  return (
    <span className={css.SidebarItemBadge} data-dot={!hasCount}>
      {children}
    </span>
  );
}

type SidebarAvatarProps = {
  /** As large as the tiles around it (400), as those of an open folder (300), or as those in a closed one (200). */
  size?: '200' | '300' | '400';
  radii?: '300' | '400';
  /** Drawn as a tile itself, for one without a picture. */
  outlined?: boolean;
};

export const SidebarAvatar = as<'div', SidebarAvatarProps>(
  ({ as: AsAvatar = 'div', size = '400', radii = '400', outlined, className, ...props }, ref) => (
    <AsAvatar
      ref={ref}
      className={classNames(css.SidebarAvatar, outlined && css.SidebarAvatarOutlined, className)}
      data-size={size}
      data-radii={radii}
      {...props}
    />
  )
);

/** Around the spaces of a folder: those in small when it is closed, their tiles when it is open. */
export const SidebarFolder = as<'div', { state?: 'Close' | 'Open' }>(
  ({ as: AsFolder = 'div', state = 'Close', className, ...props }, ref) => (
    <AsFolder
      ref={ref}
      className={classNames(css.SidebarFolder, className)}
      data-state={state}
      {...props}
    />
  )
);
