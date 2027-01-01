import React, { ReactNode, RefObject, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { FocusTrap } from 'focus-trap-react';
import {
  Box,
  Icon,
  IconButton,
  IconSrc,
  Icons,
  Line,
  Menu,
  MenuItem,
  RectCords,
  Spinner,
  Text,
  config,
  toRem,
} from 'folds';
import { PopOut } from '../../components/popout';
import { ACT } from '../../hooks/useMeantPress';
import { stopPropagation } from '../../utils/keyboard';

/** One thing a menu does. */
export function Option({
  icon,
  critical,
  acts,
  children,
  onClick,
}: {
  icon: IconSrc;
  critical?: boolean;
  /** It does something for good at once: see `useMeantPress`. */
  acts?: boolean;
  children: ReactNode;
  onClick: () => void;
}) {
  return (
    <MenuItem
      size="300"
      radii="300"
      role="menuitem"
      variant={critical ? 'Critical' : 'Surface'}
      fill="None"
      before={<Icon size="100" src={icon} />}
      onClick={onClick}
      {...(acts ? ACT : undefined)}
    >
      <Text as="span" size="T300" truncate style={{ flexGrow: 1 }}>
        {children}
      </Text>
    </MenuItem>
  );
}

export function OptionGroup({ children }: { children: ReactNode }) {
  return (
    <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
      {children}
    </Box>
  );
}

export function OptionLine() {
  return <Line variant="Surface" size="300" />;
}

/** Makes the handler of something in a menu: the menu closes, and it is done. */
export type Then = (act: () => void) => () => void;

/**
 * A menu's place, by the button that opens it. What is chosen in it is done
 * once the menu is gone and the button has the focus: a dialog it opens gives
 * the focus back there.
 */
export const useMenu = (button: RefObject<HTMLElement | null>) => {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  const open = () => setCords(button.current?.getBoundingClientRect());
  const then: Then = (act) => () => {
    flushSync(close);
    button.current?.focus({ preventScroll: true });
    act();
  };
  return { cords, open, close, then };
};

/** The menu that `children` make up, at whatever was pressed; a sheet on a phone. */
export function OptionMenu({
  label,
  cords,
  onClose,
  children,
}: {
  label: string;
  cords: RectCords | undefined;
  onClose: () => void;
  children: ReactNode;
}) {
  return (
    <PopOut
      anchor={cords}
      offset={6}
      position="Bottom"
      align="End"
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: onClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
          }}
        >
          <Menu
            role="menu"
            aria-label={label}
            style={{ minWidth: toRem(180), maxWidth: toRem(320) }}
          >
            {children}
          </Menu>
        </FocusTrap>
      }
    />
  );
}

/** The three dots, and the menu they open. */
export function OptionsButton({
  label,
  size = 'small',
  busy,
  className,
  onNear,
  children,
}: {
  label: string;
  size?: 'small' | 'medium' | 'large';
  busy?: boolean;
  className?: string;
  /** The pointer or the focus came to it: what the menu needs can be loaded. */
  onNear?: () => void;
  children: (then: Then) => ReactNode;
}) {
  const button = useRef<HTMLButtonElement>(null);
  const { cords, open, close, then } = useMenu(button);
  const icon = ({ small: '100', medium: '200', large: '400' } as const)[size];
  return (
    <>
      <IconButton
        className={className}
        size={size === 'small' ? '300' : '400'}
        radii={size === 'small' ? '300' : '400'}
        variant="Surface"
        fill="None"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={!!cords}
        aria-pressed={!!cords}
        aria-busy={busy || undefined}
        onPointerEnter={onNear}
        onFocus={onNear}
        onClick={open}
        ref={button}
      >
        {busy ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon src={Icons.VerticalDots} size={icon} />
        )}
      </IconButton>
      <OptionMenu label={label} cords={cords} onClose={close}>
        {children(then)}
      </OptionMenu>
    </>
  );
}
