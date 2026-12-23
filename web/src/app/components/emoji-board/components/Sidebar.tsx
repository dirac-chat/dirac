import React, { ReactNode, memo } from 'react';
import { Icon, IconButton, IconSrc, Line, Scroll, Text, Tooltip, TooltipProvider } from 'folds';
import { PackPicture } from './Item';
import * as css from './styles.css';

type ChildrenProps = { children: ReactNode };

export function Sidebar({ children }: ChildrenProps) {
  return (
    <Scroll size="0">
      <div className={css.SidebarContent}>{children}</div>
    </Scroll>
  );
}

/** The short line between two parts of the column. */
export function SidebarDivider() {
  return <Line className={css.SidebarDivider} variant="Surface" size="300" />;
}

/** The kinds of ordinary emoji: some of them are in sight however many packs there are. */
export function SidebarKinds({ children }: ChildrenProps) {
  return <div className={css.SidebarKinds}>{children}</div>;
}

type GroupButtonProps = {
  id: string;
  label: string;
  /** The list stands at this group. */
  active: boolean;
  onSelect: (id: string) => void;
  /** An icon, or the `mxc://` address of a picture. */
  image: IconSrc | string | undefined;
};
/** Brings a group of the list to the top. */
export const GroupButton = memo(({ id, label, active, onSelect, image }: GroupButtonProps) => (
  <TooltipProvider
    position="Left"
    delay={500}
    tooltip={
      <Tooltip>
        <Text size="T300">{label}</Text>
      </Tooltip>
    }
  >
    {(triggerRef) => (
      <IconButton
        ref={triggerRef}
        type="button"
        variant="Surface"
        size="400"
        radii="300"
        aria-label={label}
        aria-pressed={active}
        onClick={() => onSelect(id)}
      >
        {typeof image === 'string' ? (
          <PackPicture mxc={image} alt={label} size={24} />
        ) : (
          image && <Icon size="400" src={image} filled={active} />
        )}
      </IconButton>
    )}
  </TooltipProvider>
));
