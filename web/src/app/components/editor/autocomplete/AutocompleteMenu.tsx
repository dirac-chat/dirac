import React, { ReactNode, useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { isKeyHotkey } from 'is-hotkey';
import { Header, Menu, Scroll, config } from 'folds';

import * as css from './AutocompleteMenu.css';
import {
  belongsToComposing,
  preventScrollWithArrowKey,
  stopPropagation,
} from '../../../utils/keyboard';
import { useAlive } from '../../../hooks/useAlive';

type AutocompleteMenuProps = {
  requestClose: () => void;
  headerContent: ReactNode;
  children: ReactNode;
};
export function AutocompleteMenu({ headerContent, requestClose, children }: AutocompleteMenuProps) {
  const alive = useAlive();
  const menuRef = useRef<HTMLDivElement>(null);

  const handleDeactivate = () => {
    if (alive()) {
      // The component is unmounted so we will not call for `requestClose`
      requestClose();
    }
  };

  return (
    <div className={css.AutocompleteMenuBase} data-autocomplete-menu>
      <div className={css.AutocompleteMenuContainer}>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            onPostDeactivate: handleDeactivate,
            returnFocusOnDeactivate: false,
            clickOutsideDeactivates: true,
            allowOutsideClick: true,
            // An input method's arrows go through its own list.
            isKeyForward: (evt: KeyboardEvent) =>
              isKeyHotkey('arrowdown', evt) && !belongsToComposing(evt),
            isKeyBackward: (evt: KeyboardEvent) =>
              isKeyHotkey('arrowup', evt) && !belongsToComposing(evt),
            escapeDeactivates: stopPropagation,
            fallbackFocus: () => menuRef.current as HTMLDivElement,
          }}
        >
          <Menu
            ref={menuRef}
            tabIndex={-1}
            className={css.AutocompleteMenu}
            onMouseDown={(evt) => {
              // Keep the IME attached while a suggestion is pressed. Refocusing
              // in onClick is too late once Android has hidden the keyboard.
              if (
                evt.button === 0 &&
                evt.target instanceof Element &&
                evt.target.closest('button')
              ) {
                evt.preventDefault();
              }
            }}
          >
            <Header className={css.AutocompleteMenuHeader} size="400">
              {headerContent}
            </Header>
            <Scroll style={{ flexGrow: 1 }} onKeyDown={preventScrollWithArrowKey}>
              <div style={{ padding: config.space.S200 }}>{children}</div>
            </Scroll>
          </Menu>
        </FocusTrap>
      </div>
    </div>
  );
}
