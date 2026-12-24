import React, { ComponentProps, MouseEvent, ReactNode, useRef, useState } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Box, Menu, RectCords, config } from 'folds';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from '../../components/drawer/focusTrap';
import { PopOut } from '../../components/popout';
import { stopPropagation } from '../../utils/keyboard';

const pressed = (key: string) => (evt: KeyboardEvent) => evt.key === key;

/** What the menus of a call have in common: arrows, Escape and a press elsewhere work in all. */
const TRAP: ComponentProps<typeof FocusTrap>['focusTrapOptions'] = {
  initialFocus: false,
  isKeyForward: pressed('ArrowDown'),
  isKeyBackward: pressed('ArrowUp'),
  escapeDeactivates: stopPropagation,
  allowOutsideClick: drawerAwareAllowOutsideClick,
  clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
};

type CallMenuProps = {
  align: 'Start' | 'Center';
  style?: ComponentProps<typeof Menu>['style'];
  /** The button that opens it. */
  button: (open: boolean, press: (evt: MouseEvent<HTMLElement>) => void) => ReactNode;
  /** The items one under another, given what closes the menu. */
  children: (close: () => void) => ReactNode;
  /** What holds the items where there can be more than fit. */
  scroll?: (items: ReactNode) => ReactNode;
};

/** A menu over one of the buttons of a call. */
export function CallMenu({ align, style, button, children, scroll }: CallMenuProps) {
  const [place, setPlace] = useState<RectCords>();
  const box = useRef<HTMLDivElement>(null);
  const close = () => setPlace(undefined);
  const items = (
    <Box style={{ padding: config.space.S100 }} direction="Column">
      {children(close)}
    </Box>
  );
  // Its items can all go while it is open, as everybody may leave the call.
  const fallbackFocus = () => box.current ?? document.body;
  const options = { ...TRAP, onDeactivate: close, fallbackFocus };
  return (
    <PopOut
      position="Top"
      align={align}
      anchor={place}
      content={
        <FocusTrap focusTrapOptions={options}>
          <Menu ref={box} tabIndex={-1} style={style}>
            {scroll ? scroll(items) : items}
          </Menu>
        </FocusTrap>
      }
    >
      {button(!!place, ({ currentTarget }) => setPlace(currentTarget.getBoundingClientRect()))}
    </PopOut>
  );
}
