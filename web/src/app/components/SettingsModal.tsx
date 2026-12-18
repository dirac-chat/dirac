import React, { ReactNode, Suspense, useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from './OverlayCenter';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import { stopPropagation } from '../utils/keyboard';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from './drawer/focusTrap';
import { useHasOpenDrawer } from './drawer/useHasOpenDrawer';
import { FullScreenView } from './FullScreenView';
import { DialogErrorBoundary } from './error-boundary';
import { FrameBackClose, LazyFrameWaiting, LazyPartBoundary } from './lazy-part';

type SettingsModalProps = {
  requestClose: () => void;
  children: ReactNode;
};

function SettingsModalContent({ requestClose, children }: SettingsModalProps) {
  const hasOpenDrawer = useHasOpenDrawer();
  const screenSize = useScreenSizeContext();
  const fullScreen = screenSize === ScreenSize.Mobile;
  const frameRef = useRef<HTMLDivElement>(null);
  // The settings' code loads on first use: the frame shows at once, and a
  // load that failed says so in it, with Try again. Until the settings show,
  // their own Back handling (`useSettingsBackNav`) is not there: full screen,
  // the frame has a close control while they load and handles Back while
  // they load and after a failed load.
  const content = (
    <LazyPartBoundary
      label="Settings"
      show="message"
      onClose={requestClose}
      besideMessage={
        fullScreen ? <FrameBackClose scope="settings-load-failed" onClose={requestClose} /> : null
      }
    >
      <Suspense
        fallback={
          fullScreen ? (
            <LazyFrameWaiting historyScope="settings-loading" requestClose={requestClose} />
          ) : null
        }
      >
        {children}
      </Suspense>
    </LazyPartBoundary>
  );

  if (fullScreen) {
    return (
      <FullScreenView
        scope="settings"
        label="Settings"
        requestClose={requestClose}
        manageHistory={false}
      >
        {content}
      </FullScreenView>
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          paused={hasOpenDrawer}
          focusTrapOptions={{
            initialFocus: false,
            clickOutsideDeactivates: drawerAwareClickOutsideDeactivates,
            allowOutsideClick: drawerAwareAllowOutsideClick,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
            // focus-trap throws on activate without a tabbable node, as while
            // the settings load: the frame holds focus then.
            fallbackFocus: () => frameRef.current as HTMLDivElement,
          }}
        >
          <Modal ref={frameRef} tabIndex={-1} size="500" variant="Background">
            {content}
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Container for the settings surfaces (user / room / space settings).
 *
 * Desktop & tablet keep the classic centered `size="500"` modal. On the mobile
 * viewport it presents edge-to-edge as a full-screen view, so the in-settings
 * menu and pages fill the screen instead of sitting inside a narrow modal.
 *
 * The Android hardware back button is wired by the settings content itself via
 * `useSettingsBackNav`, which owns the menu/page history levels. This wrapper
 * handles it only until that content shows (while its code loads, or after the
 * load failed), and contains crashes in the settings.
 */
export function SettingsModal({ requestClose, children }: SettingsModalProps) {
  return (
    <DialogErrorBoundary label="Settings" onClose={requestClose}>
      <SettingsModalContent requestClose={requestClose}>{children}</SettingsModalContent>
    </DialogErrorBoundary>
  );
}
