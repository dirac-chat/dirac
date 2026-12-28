import React, { MouseEventHandler, ReactNode, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Button, Menu, RectCords, Text, config } from 'folds';
import { useMenuInDrawer } from '../hooks/usePointerInput';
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
  const inSheet = useMenuInDrawer(place);
  // The box also ends as it turns into a sheet, in a window that gets narrow:
  // only a press beside it and Escape close it.
  const left = useRef(false);
  const leaves = (does: boolean) => {
    left.current = does;
    return does;
  };
  return (
    <PopOut
      anchor={place}
      position="Bottom"
      align="Center"
      content={
        <FocusTrap
          focusTrapOptions={{
            onDeactivate: () => {
              if (inSheet || left.current) setPlace(undefined);
            },
            clickOutsideDeactivates: (evt) => leaves(drawerAwareClickOutsideDeactivates(evt)),
            allowOutsideClick: drawerAwareAllowOutsideClick,
            escapeDeactivates: (evt) => leaves(stopPropagation(evt)),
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
      {children((evt) => {
        left.current = false;
        setPlace(evt.currentTarget.getBoundingClientRect());
      }, !!place)}
    </PopOut>
  );
}
