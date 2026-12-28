import React, { MouseEventHandler, ReactNode, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Menu, RectCords, Text, config } from 'folds';
import { stopPropagation } from '../utils/keyboard';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from './drawer/focusTrap';
import { PopOut } from './popout';

type HexColorPickerPopOutProps = {
  /** Draws the button that opens the box at itself. */
  children: (onOpen: MouseEventHandler<HTMLElement>, opened: boolean) => ReactNode;
  picker: ReactNode;
  /** Takes the color away; without it there is none to take. */
  onRemove?: () => void;
};

/** A color picker in a box at the button that opens it. It stays while colors are tried. */
export function HexColorPickerPopOut({ children, picker, onRemove }: HexColorPickerPopOutProps) {
  const [place, setPlace] = useState<RectCords>();
  return (
    <PopOut
      anchor={place}
      position="Bottom"
      align="Center"
      content={
        <FocusTrap
          focusTrapOptions={{
            onDeactivate: () => setPlace(undefined),
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Menu
            style={{
              padding: config.space.S100,
              borderRadius: config.radii.R500,
              // The picker's knob reaches over its edge.
              overflow: 'initial',
            }}
          >
            <Box direction="Column" gap="200">
              {picker}
              {onRemove && (
                <Button size="300" variant="Secondary" fill="Soft" radii="400" onClick={onRemove}>
                  <Text size="B300">Remove</Text>
                </Button>
              )}
            </Box>
          </Menu>
        </FocusTrap>
      }
    >
      {children((evt) => setPlace(evt.currentTarget.getBoundingClientRect()), !!place)}
    </PopOut>
  );
}
