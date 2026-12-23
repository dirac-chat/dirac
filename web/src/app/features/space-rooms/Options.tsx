import React, { ReactNode, useState } from 'react';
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
import { stopPropagation } from '../../utils/keyboard';

/** One thing a menu does. */
export function Option({
  icon,
  critical,
  children,
  onClick,
}: {
  icon: IconSrc;
  critical?: boolean;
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
  size?: 'small' | 'large';
  busy?: boolean;
  className?: string;
  /** The pointer or the focus came to it: what the menu needs can be loaded. */
  onNear?: () => void;
  children: (close: () => void) => ReactNode;
}) {
  const [cords, setCords] = useState<RectCords>();
  const close = () => setCords(undefined);
  const icon = size === 'small' ? '100' : '400';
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
        onClick={(evt: React.MouseEvent<HTMLButtonElement>) =>
          setCords(evt.currentTarget.getBoundingClientRect())
        }
      >
        {busy ? (
          <Spinner size="100" variant="Secondary" />
        ) : (
          <Icon src={Icons.VerticalDots} size={icon} />
        )}
      </IconButton>
      <OptionMenu label={label} cords={cords} onClose={close}>
        {children(close)}
      </OptionMenu>
    </>
  );
}
