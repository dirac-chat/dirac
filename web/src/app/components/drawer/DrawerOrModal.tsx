import React, { ComponentProps, ReactNode } from 'react';
import FocusTrap from 'focus-trap-react';
import { Modal, Overlay, OverlayBackdrop, OverlayCenter } from 'folds';

import { Drawer } from './Drawer';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { stopPropagation } from '../../utils/keyboard';

type DrawerOrModalProps = {
  open: boolean;
  requestClose: () => void;
  /** Scope for the Android back-button history integration (mobile drawer). */
  scope: string;
  children: ReactNode;
  modalSize?: ComponentProps<typeof Modal>['size'];
  modalVariant?: ComponentProps<typeof Modal>['variant'];
  /**
   * Size the desktop modal to its content instead of stretching to the size
   * variant's max height. Use for short, fixed-content prompts; leave off for
   * surfaces with scrollable lists that should fill the available height.
   */
  modalFlexHeight?: boolean;
};

/**
 * Renders a bottom-sheet `Drawer` on mobile/touch and the classic centered
 * `Overlay` + `Modal` on desktop. Use for surfaces that should feel like a
 * drawer on phones (e.g. the reactions / read-receipts viewers) but keep the
 * desktop modal presentation.
 */
export function DrawerOrModal({
  open,
  requestClose,
  scope,
  children,
  modalSize = '300',
  modalVariant = 'Surface',
  modalFlexHeight = false,
}: DrawerOrModalProps) {
  const screenSize = useScreenSizeContext();
  const useDrawer = screenSize === ScreenSize.Mobile || mobileOrTablet();

  if (useDrawer) {
    return (
      <Drawer open={open} requestClose={requestClose} scope={scope}>
        {children}
      </Drawer>
    );
  }

  return (
    <Overlay open={open} backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: false,
            onDeactivate: requestClose,
            clickOutsideDeactivates: true,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Modal variant={modalVariant} size={modalSize} flexHeight={modalFlexHeight}>
            {children}
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
