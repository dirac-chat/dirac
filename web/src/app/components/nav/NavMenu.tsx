import React, { ComponentProps, MouseEventHandler, ReactNode, forwardRef, useState } from 'react';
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

const FORWARD = ['ArrowDown', 'ArrowRight'];
const BACKWARD = ['ArrowUp', 'ArrowLeft'];

type NavMenuProps = Pick<
  ComponentProps<typeof PopOut>,
  'position' | 'align' | 'offset' | 'alignOffset'
> & {
  /** Where it opens; it is closed without. */
  cords: RectCords | undefined;
  onClose: () => void;
  /** The most it is wide; without, it is as wide as what it holds. */
  width?: number;
  /**
   * Opened from another menu, beside which it stands: the keys to the left and
   * right move in it as well, and that menu has the focus again afterwards.
   */
  nested?: boolean;
  menu: ReactNode;
  /** What opens it, where that has to stay in its place. */
  children?: ReactNode;
};
/** A menu of the lists: beside what opened it, or a sheet under a finger. */
export function NavMenu({
  cords,
  onClose,
  width,
  nested = false,
  menu,
  children,
  ...place
}: NavMenuProps) {
  const isKey = (keys: string[]) => (evt: KeyboardEvent) =>
    keys.slice(0, nested ? 2 : 1).includes(evt.key);
  return (
    <PopOut
      anchor={cords}
      {...place}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: nested,
            onDeactivate: onClose,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: isKey(FORWARD),
            isKeyBackward: isKey(BACKWARD),
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu
            style={width === undefined ? undefined : { maxWidth: toRem(width), width: '100vw' }}
          >
            {menu}
          </Menu>
        </FocusTrap>
      }
    >
      {children}
    </PopOut>
  );
}

type NavIconButtonProps = {
  label: string;
  icon: IconSrc;
  /** For the heading of a section, not of the list. */
  small?: boolean;
  /** Whether what it opens is open. */
  pressed: boolean;
  onClick: MouseEventHandler<HTMLButtonElement>;
};
/** A button at the end of a heading; a small one has its name as a tooltip too. */
export function NavIconButton({ label, icon, small, pressed, onClick }: NavIconButtonProps) {
  return (
    <IconButton
      type="button"
      className={small ? TouchReach : undefined}
      size={small ? '300' : '400'}
      radii={small ? '300' : '400'}
      variant="Background"
      aria-label={label}
      aria-pressed={pressed}
      title={small ? label : undefined}
      onClick={onClick}
    >
      <Icon src={icon} size={small ? '50' : '200'} />
    </IconButton>
  );
}

type NavMenuButtonProps = Pick<NavIconButtonProps, 'label' | 'icon' | 'small'> & {
  width?: number;
  menu: (close: () => void) => ReactNode;
};
/** A button of the lists that opens a menu under it. */
export function NavMenuButton({ label, icon, small = false, width, menu }: NavMenuButtonProps) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  return (
    <>
      <NavIconButton
        label={label}
        icon={icon}
        small={small}
        pressed={!!cords}
        onClick={(evt) => {
          const own = evt.currentTarget.getBoundingClientRect();
          setCords((open) => (open ? undefined : own));
        }}
      />
      <NavMenu
        cords={cords}
        onClose={close}
        width={width}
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
  /** The icon stands before the words, not at the end of the row. */
  iconFirst?: boolean;
  children: ReactNode;
};
export const NavMenuItem = forwardRef<HTMLButtonElement, NavMenuItemProps>(
  ({ icon, iconFirst = false, children, ...props }, ref) => {
    const drawn = typeof icon === 'function' ? <Icon size="100" src={icon as IconSrc} /> : icon;
    return (
      <MenuItem
        size="300"
        radii="300"
        {...props}
        before={iconFirst && drawn}
        after={!iconFirst && drawn}
        ref={ref}
      >
        <Text as="span" size="T300" truncate style={{ flexGrow: 1 }}>
          {children}
        </Text>
      </MenuItem>
    );
  }
);
