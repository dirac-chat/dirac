import React, { RefObject, Suspense, useEffect, useLayoutEffect, useRef } from 'react';
import { PanelErrorBoundary } from '../../components/error-boundary';
import { LazyPartBoundary, lazyPart } from '../../components/lazy-part';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { setOverlayBackHandler } from '../../pages/client/androidBack';
import { owedPlace, returnPlace } from '../../utils/dialogFocus';
import { dialogOpen } from '../../utils/dom';
import { stopPropagation } from '../../utils/keyboard';
import { coverPage } from '../../utils/pageCover';
import { FOCUS_HOLDER_ATTRIBUTE } from '../../utils/touchFocusGuard';
import type { SettingsAddress } from './address';
import { useSettingsAddress, useSettingsPlace } from './useSettingsPlace';
import * as css from './SettingsLayer.css';

const SettingsPlace = lazyPart<{ address: SettingsAddress }>(() =>
  import('./SettingsPlace').then((module) => module.SettingsPlace)
);

const RoomPlace = lazyPart<{ address: SettingsAddress }>(() =>
  import('./room/RoomPlace').then((module) => module.RoomPlace)
);

/**
 * Escape leaves the settings, unless a dialog or a menu open over them takes
 * it. In a field with text not kept yet it only leaves the field.
 */
const useEscape = (root: RefObject<HTMLElement | null>, leave: () => void) => {
  useEffect(() => {
    let taken = false;
    // Before anything handles the key: a dialog that it closes is still there.
    const first = (evt: KeyboardEvent) => {
      if (evt.key === 'Escape') taken = dialogOpen();
    };
    const last = (evt: KeyboardEvent) => {
      if (evt.key !== 'Escape' || taken || evt.defaultPrevented) return;
      // Some browsers send the one that ends a composition with its key code.
      if (evt.isComposing || evt.keyCode === 229) return;
      if (stopPropagation(evt)) leave();
      else root.current?.focus({ preventScroll: true });
    };
    window.addEventListener('keydown', first, true);
    window.addEventListener('keydown', last);
    return () => {
      window.removeEventListener('keydown', first, true);
      window.removeEventListener('keydown', last);
    };
  }, [root, leave]);
};

function OpenSettings({ address }: { address: SettingsAddress }) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const { close, stepBack } = useSettingsPlace();
  const root = useRef<HTMLDivElement>(null);
  useEscape(root, close);

  useLayoutEffect(coverPage, []);
  // The focus goes into the settings and comes back to where the user was: the
  // message box for who pressed the gear with a mouse, the gear for the keys.
  useLayoutEffect(() => {
    const { activeElement } = document;
    const before = owedPlace() ?? (activeElement?.matches(':focus-visible') ? activeElement : null);
    root.current?.focus({ preventScroll: true });
    return () => {
      // Once the page takes focus again.
      window.setTimeout(() => {
        const now = document.activeElement;
        if (now && now !== document.body) return;
        returnPlace(null, before)?.focus({ preventScroll: true });
      });
    };
  }, []);
  // Android's Back goes one step back in them, and leaves them from the first.
  useEffect(
    () =>
      setOverlayBackHandler(() => {
        stepBack();
        return true;
      }),
    [stepBack]
  );

  return (
    <div
      ref={root}
      tabIndex={-1}
      role="region"
      aria-label="Settings"
      className={phone ? css.Whole : css.Beside}
      data-testid="settings"
      {...{ [FOCUS_HOLDER_ATTRIBUTE]: '' }}
    >
      <PanelErrorBoundary
        label="Settings"
        resetKeys={[address.room, address.page, address.account]}
      >
        <LazyPartBoundary label="Settings" show="message" onClose={close}>
          <Suspense fallback={null}>
            {address.room ? <RoomPlace address={address} /> : <SettingsPlace address={address} />}
          </Suspense>
        </LazyPartBoundary>
      </PanelErrorBoundary>
    </div>
  );
}

/** The settings over the client's page, while the address shows them. */
export function SettingsLayer() {
  const address = useSettingsAddress();
  if (!address) return null;
  return <OpenSettings address={address} />;
}
