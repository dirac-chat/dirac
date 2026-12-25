import React, { MouseEvent, ReactNode, useLayoutEffect, useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Header, Menu, Scroll, Text } from 'folds';
import { isKeyHotkey } from 'is-hotkey';
import {
  belongsToComposing,
  preventScrollWithArrowKey,
  stopPropagation,
} from '../../../utils/keyboard';
import * as css from './AutocompleteMenu.css';

/**
 * Asks once to be closed, and never after it is gone: the box takes the focus
 * when it is asked, and by then something else can have it.
 */
const useAskOnce = (ask: () => void): (() => void) => {
  const latest = useRef(ask);
  const canAsk = useRef(true);
  useLayoutEffect(() => {
    latest.current = ask;
  });
  useLayoutEffect(() => {
    // Strict mode takes it down once for trial.
    canAsk.current = true;
    return () => {
      canAsk.current = false;
    };
  }, []);
  return () => {
    if (!canAsk.current) return;
    canAsk.current = false;
    latest.current();
  };
};

/** The arrows go through the suggestions, unless an input method chooses among its words with them. */
const isArrow = (arrow: string) => (evt: KeyboardEvent) =>
  !belongsToComposing(evt) && isKeyHotkey(arrow, evt);

type AutocompleteMenuProps = {
  requestClose: () => void;
  headerContent: ReactNode;
  children: ReactNode;
};
/**
 * The list of suggestions over the message box, which keeps the focus while
 * the list opens. Whoever shows it gives the focus back when it closes.
 */
export function AutocompleteMenu({ requestClose, headerContent, children }: AutocompleteMenuProps) {
  const menuRef = useRef<HTMLDivElement>(null);
  const close = useAskOnce(requestClose);

  /** A press on a suggestion leaves the focus in the box; one on the bar of the list scrolls it. */
  const keepFocus = (evt: MouseEvent) => {
    if (evt.button === 0 && (evt.target as Element).closest('button')) evt.preventDefault();
  };

  return (
    <div className={css.Frame} data-autocomplete-menu>
      <FocusTrap
        focusTrapOptions={{
          initialFocus: false,
          fallbackFocus: () => menuRef.current ?? document.body,
          returnFocusOnDeactivate: false,
          // After the press, which would take away the focus that the box is given.
          onPostDeactivate: close,
          clickOutsideDeactivates: true,
          allowOutsideClick: true,
          isKeyForward: isArrow('arrowdown'),
          isKeyBackward: isArrow('arrowup'),
          escapeDeactivates: stopPropagation,
        }}
      >
        <Menu
          ref={menuRef}
          className={css.Suggestions}
          tabIndex={-1}
          onMouseDown={keepFocus}
          onKeyDown={preventScrollWithArrowKey}
        >
          <Header className={css.Head} size="400">
            <Text size="L400">{headerContent}</Text>
          </Header>
          <Scroll>
            <div className={css.Rows}>{children}</div>
          </Scroll>
        </Menu>
      </FocusTrap>
    </div>
  );
}
