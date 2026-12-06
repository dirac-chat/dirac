import { FocusTrap } from 'focus-trap-react';
import React from 'react';
import { config, Menu, MenuItem, Text } from 'folds';
import { stopPropagation } from '../utils/keyboard';

type MembershipFilterMenuProps = {
  requestClose: () => void;
  names: string[];
  selected: number;
  onSelect: (index: number) => void;
};
export function MembershipFilterMenu({
  names,
  selected,
  onSelect,
  requestClose,
}: MembershipFilterMenuProps) {
  return (
    <FocusTrap
      focusTrapOptions={{
        initialFocus: false,
        onDeactivate: requestClose,
        clickOutsideDeactivates: true,
        isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
        isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
        escapeDeactivates: stopPropagation,
      }}
    >
      <Menu style={{ padding: config.space.S100 }}>
        {names.map((name, index) => (
          <MenuItem
            key={name}
            variant="Surface"
            aria-pressed={selected === index}
            size="300"
            radii="300"
            onClick={() => {
              onSelect(index);
              requestClose();
            }}
          >
            <Text size="T300">{name}</Text>
          </MenuItem>
        ))}
      </Menu>
    </FocusTrap>
  );
}
