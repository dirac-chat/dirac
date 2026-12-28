import React, { ReactNode, useState } from 'react';
import { Box, Chip, Menu, MenuItem, RectCords, Text, config } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../../components/drawer/focusTrap';
import { PopOut } from '../../../components/popout';
import { TouchReach } from '../../../styles/TouchReach.css';
import { stopPropagation } from '../../../utils/keyboard';

type ChoiceButtonProps = {
  /** What is chosen here, for a screen reader: the button itself shows only the choice. */
  label: string;
  options: readonly { name: string }[];
  /** The index of the chosen one. */
  chosen: number;
  onChoose: (index: number) => void;
  /** The end of the button its menu lines up with. */
  align: 'Start' | 'End';
  before?: ReactNode;
  after?: ReactNode;
};

/** A small button that shows which of a few options is chosen, with a menu of them all. */
export function ChoiceButton({
  label,
  options,
  chosen,
  onChoose,
  align,
  before,
  after,
}: ChoiceButtonProps) {
  const [anchor, setAnchor] = useState<RectCords>();
  const close = () => setAnchor(undefined);
  const { name } = options[chosen];

  return (
    <PopOut
      anchor={anchor}
      position="Bottom"
      align={align}
      offset={4}
      content={
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onDeactivate: close,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            isKeyForward: (evt: KeyboardEvent) => evt.key === 'ArrowDown',
            isKeyBackward: (evt: KeyboardEvent) => evt.key === 'ArrowUp',
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu style={{ padding: config.space.S100 }}>
            <Box direction="Column">
              {options.map((option, index) => (
                <MenuItem
                  key={option.name}
                  size="300"
                  radii="300"
                  aria-pressed={index === chosen}
                  onClick={() => {
                    onChoose(index);
                    close();
                  }}
                >
                  <Text size="T300">{option.name}</Text>
                </MenuItem>
              ))}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      <Chip
        className={TouchReach}
        variant="Background"
        size="400"
        radii="300"
        before={before}
        after={after}
        aria-label={`${label}: ${name}`}
        aria-expanded={!!anchor}
        onClick={(evt) => setAnchor(evt.currentTarget.getBoundingClientRect())}
      >
        <Text size="T200">{name}</Text>
      </Chip>
    </PopOut>
  );
}
