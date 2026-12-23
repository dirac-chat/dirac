import { Box, Icon, Icons, Menu, MenuItem, RectCords, Spinner, Text, config } from 'folds';
import React, { MouseEventHandler, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { drawerAwareAllowOutsideClick, drawerAwareClickOutsideDeactivates } from '../../../components/drawer/focusTrap';
import { stopPropagation } from '../../../utils/keyboard';
import { PopOut } from '../../../components/popout';
import { SettingMenuButton } from '../../../components/setting-tile';

export type NotificationLevelOption<T extends string> = {
  label: string;
  value: T;
};

type NotificationModeSwitcherProps<T extends string> = {
  value: T;
  options: NotificationLevelOption<T>[];
  onChange: (mode: T) => void | Promise<void>;
  changing?: boolean;
};

export function NotificationModeSwitcher<T extends string>({
  value,
  options,
  onChange,
  changing,
}: NotificationModeSwitcherProps<T>) {
  const [menuCords, setMenuCords] = useState<RectCords>();
  const selected = options.find((option) => option.value === value);

  const handleMenu: MouseEventHandler<HTMLButtonElement> = (evt) => {
    setMenuCords(evt.currentTarget.getBoundingClientRect());
  };

  const handleSelect = (mode: T) => {
    setMenuCords(undefined);
    onChange(mode);
  };

  return (
    <>
      <SettingMenuButton
        size="300"
        variant="Secondary"
        outlined
        fill="Soft"
        radii="300"
        after={
          changing ? (
            <Spinner variant="Secondary" size="300" />
          ) : (
            <Icon size="300" src={Icons.ChevronBottom} />
          )
        }
        onClick={handleMenu}
        disabled={changing}
      >
        <Text size="T300">{selected?.label ?? value}</Text>
      </SettingMenuButton>
      <PopOut
        anchor={menuCords}
        offset={5}
        position="Bottom"
        align="End"
        content={
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: () => setMenuCords(undefined),
              clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
              allowOutsideClick: drawerAwareAllowOutsideClick,
              isKeyForward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowDown' || evt.key === 'ArrowRight',
              isKeyBackward: (evt: KeyboardEvent) =>
                evt.key === 'ArrowUp' || evt.key === 'ArrowLeft',
              escapeDeactivates: stopPropagation,
            }}
          >
            <Menu>
              <Box direction="Column" gap="100" style={{ padding: config.space.S100 }}>
                {options.map((option) => (
                  <MenuItem
                    key={option.value}
                    size="300"
                    variant="Surface"
                    aria-selected={option.value === value}
                    radii="300"
                    onClick={() => handleSelect(option.value)}
                  >
                    <Box grow="Yes">
                      <Text size="T300">{option.label}</Text>
                    </Box>
                  </MenuItem>
                ))}
              </Box>
            </Menu>
          </FocusTrap>
        }
      />
    </>
  );
}
