import classNames from 'classnames';
import { as, Avatar, Text, Tooltip, TooltipProvider, toRem } from 'folds';
import React, { ComponentProps, ReactNode, RefCallback } from 'react';
import * as css from './Sidebar.css';
import { usePointerInput } from '../../hooks/usePointerInput';

/**
 * On a touch screen a tile takes taps a little beyond its picture: the rail's
 * whole width and half the gap to its neighbors. A tile whose own element is
 * not the control passes the tap on to the control inside it.
 */
function TouchTarget() {
  return (
    <span
      className={css.SidebarItemTouchTarget}
      aria-hidden
      onClick={(evt) => {
        const item = evt.currentTarget.parentElement;
        if (!item || item.matches('button, a')) return;
        item.querySelector<HTMLElement>('button, a')?.click();
      }}
    />
  );
}

export const SidebarItem = as<'div', css.SidebarItemVariants>(
  ({ as: AsSidebarAvatarBox = 'div', className, active, children, ...props }, ref) => (
    <AsSidebarAvatarBox
      className={classNames(css.SidebarItem({ active }), className)}
      data-selected={active ? 'true' : undefined}
      // Said of the control itself; a tile that only holds one is none.
      aria-current={active && AsSidebarAvatarBox !== 'div' ? 'true' : undefined}
      {...props}
      ref={ref}
    >
      {children}
      <TouchTarget />
    </AsSidebarAvatarBox>
  )
);

export const SidebarItemBadge = as<'div', css.SidebarItemBadgeVariants>(
  ({ as: AsSidebarBadgeBox = 'div', className, hasCount, ...props }, ref) => (
    <AsSidebarBadgeBox
      className={classNames(css.SidebarItemBadge({ hasCount }), className)}
      {...props}
      ref={ref}
    />
  )
);

// Nothing hovers under a finger: a tap would leave the name standing over
// the room list beside the rail.
function TileName({ children }: { children: ReactNode }) {
  if (usePointerInput() === 'touch') return null;
  return (
    <Tooltip style={{ maxWidth: toRem(280) }}>
      <Text size="H5">{children}</Text>
    </Tooltip>
  );
}

export function SidebarItemTooltip({
  tooltip,
  children,
}: {
  tooltip?: ReactNode | string;
  children: (triggerRef: RefCallback<HTMLElement | SVGElement>) => ReactNode;
}) {
  if (!tooltip) {
    return children(() => undefined);
  }

  return (
    <TooltipProvider delay={400} position="Right" tooltip={<TileName>{tooltip}</TileName>}>
      {children}
    </TooltipProvider>
  );
}

export const SidebarAvatar = as<'div', css.SidebarAvatarVariants & ComponentProps<typeof Avatar>>(
  ({ className, size, outlined, radii, ...props }, ref) => (
    <Avatar
      className={classNames(css.SidebarAvatar({ size, outlined }), className)}
      radii={radii}
      {...props}
      ref={ref}
    />
  )
);

export const SidebarFolder = as<'div', css.SidebarFolderVariants>(
  ({ as: AsSidebarFolder = 'div', className, state, ...props }, ref) => (
    <AsSidebarFolder
      className={classNames(css.SidebarFolder({ state }), className)}
      {...props}
      ref={ref}
    />
  )
);

export const SidebarFolderDropTarget = as<'div', css.SidebarFolderDropTargetVariants>(
  ({ as: AsSidebarFolderDropTarget = 'div', className, position, ...props }, ref) => (
    <AsSidebarFolderDropTarget
      className={classNames(css.SidebarFolderDropTarget({ position }), className)}
      {...props}
      ref={ref}
    />
  )
);
