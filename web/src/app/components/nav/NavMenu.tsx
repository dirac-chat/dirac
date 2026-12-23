import React, { ComponentProps, ReactNode, forwardRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Icon,
  IconButton,
  IconSrc,
  Menu,
  MenuItem,
  RectCords,
  Text,
  config,
  toRem,
} from 'folds';
import { TouchReach } from '../../styles/TouchReach.css';
import { stopPropagation } from '../../utils/keyboard';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../drawer/focusTrap';
import { PopOut } from '../popout';

type NavMenuProps = Pick<ComponentProps<typeof PopOut>, 'position' | 'align' | 'offset'> & {
  /** Where it opens; it is closed without. */
  cords: RectCords | undefined;
  onClose: () => void;
  width?: number;
  menu: ReactNode;
  /** What opens it, where that has to stay in its place. */
  children?: ReactNode;
};
/** A menu of the lists: beside what opened it, or a sheet under a finger. */
export function NavMenu({ cords, onClose, width = 160, menu, children, ...place }: NavMenuProps) {
  return (
    <PopOut
      anchor={cords}
      {...place}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: false,
            onDeactivate: onClose,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu style={{ maxWidth: toRem(width), width: '100vw' }}>{menu}</Menu>
        </FocusTrap>
      }
    >
      {children}
    </PopOut>
  );
}

type NavMenuButtonProps = {
  label: string;
  icon: IconSrc;
  /** For the heading of a section, not of the list. */
  small?: boolean;
  menu: (close: () => void) => ReactNode;
};
/** A button of the lists that opens a menu under it. */
export function NavMenuButton({ label, icon, small, menu }: NavMenuButtonProps) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  return (
    <>
      <IconButton
        type="button"
        className={small ? TouchReach : undefined}
        size={small ? '300' : '400'}
        radii={small ? '300' : '400'}
        variant="Background"
        fill="None"
        aria-label={label}
        aria-pressed={!!cords}
        onClick={(evt) => setCords(evt.currentTarget.getBoundingClientRect())}
      >
        <Icon src={icon} size={small ? '100' : '200'} />
      </IconButton>
      <NavMenu
        cords={cords}
        onClose={close}
        position="Bottom"
        align="End"
        offset={6}
        menu={menu(close)}
      />
    </>
  );
}

export function NavMenuGroup({ children }: { children: ReactNode }) {
  return (
    <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
      {children}
    </Box>
  );
}

type NavMenuItemProps = Omit<ComponentProps<typeof MenuItem>, 'children' | 'before' | 'after'> & {
  icon: IconSrc | ReactNode;
  children: string;
};
export const NavMenuItem = forwardRef<HTMLButtonElement, NavMenuItemProps>(
  ({ icon, children, ...props }, ref) => (
    <MenuItem
      size="300"
      radii="300"
      {...props}
      after={typeof icon === 'function' ? <Icon size="100" src={icon as IconSrc} /> : icon}
      ref={ref}
    >
      <Text as="span" size="T300" truncate style={{ flexGrow: 1 }}>
        {children}
      </Text>
    </MenuItem>
  )
);
