import React, { ComponentProps, ReactNode, useRef } from 'react';
import { FocusTrap } from 'focus-trap-react';
import { Dialog, Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from '../OverlayCenter';

import { Drawer } from './Drawer';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { stopPropagation } from '../../utils/keyboard';
import { FullScreenView } from '../FullScreenView';
import { DialogErrorBoundary } from '../error-boundary';

type DrawerOrModalProps = {
  open: boolean;
  requestClose: () => void;
  /** Scope for the Android back-button history integration. */
  scope: string;
  children: ReactNode;
  /** The content already supplies its desktop Dialog or Modal frame. */
  desktopContent?: boolean;
  /** Use a compact Dialog frame on desktop. */
  dialog?: boolean;
  /** Longer workflows use a full-screen mobile page; contextual dialogs use a drawer. */
  mobilePresentation?: 'drawer' | 'fullscreen';
  /** Preserve specialized desktop focus behavior, e.g. verification flows. */
  focusTrapOptions?: ComponentProps<typeof FocusTrap>['focusTrapOptions'];
  label?: string;
  modalSize?: ComponentProps<typeof Modal>['size'];
  modalVariant?: ComponentProps<typeof Modal>['variant'];
  /**
   * Size the desktop modal to its content instead of stretching to the size
   * variant's max height. Use for short, fixed-content prompts; leave off for
   * surfaces with scrollable lists that should fill the available height.
   */
  modalFlexHeight?: boolean;
  /** A touch gesture uses a drawer even on a wide convertible display. */
  forceDrawer?: boolean;
  drawerMaxWidth?: number;
};

function DrawerOrModalContent({
  open,
  requestClose,
  scope,
  children,
  desktopContent = false,
  dialog = false,
  mobilePresentation = 'drawer',
  focusTrapOptions,
  label,
  modalSize = '300',
  modalVariant = 'Surface',
  modalFlexHeight = false,
  forceDrawer = false,
  drawerMaxWidth,
}: DrawerOrModalProps) {
  const screenSize = useScreenSizeContext();
  const frameRef = useRef<HTMLDivElement>(null);
  const useDrawer = forceDrawer || screenSize === ScreenSize.Mobile || mobileOrTablet();

  if (useDrawer) {
    if (mobilePresentation === 'fullscreen') {
      return open ? (
        <FullScreenView
          label={label}
          scope={scope}
          requestClose={requestClose}
          focusTrapOptions={focusTrapOptions}
        >
          {children}
        </FullScreenView>
      ) : null;
    }
    return (
      <Drawer
        open={open}
        requestClose={requestClose}
        scope={scope}
        label={label}
        maxWidth={drawerMaxWidth}
      >
        {children}
      </Drawer>
    );
  }

  let desktopView = children;
  if (!desktopContent) {
    desktopView = dialog ? (
      <Dialog ref={frameRef} tabIndex={-1} variant={modalVariant}>
        {children}
      </Dialog>
    ) : (
      <Modal
        ref={frameRef}
        tabIndex={-1}
        variant={modalVariant}
        size={modalSize}
        flexHeight={modalFlexHeight}
      >
        {children}
      </Modal>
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
            // focus-trap throws on activate when the content has no tabbable node
            // (e.g. a read-only list), so let the frame itself hold focus.
            fallbackFocus: desktopContent ? undefined : () => frameRef.current as HTMLDivElement,
            ...focusTrapOptions,
          }}
        >
          {desktopView}
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}

/**
 * Adapts desktop dialogs to mobile. Contextual dialogs default to a drawer;
 * reading, editing, and multi-step workflows can opt into a full-screen page.
 * A crash inside the dialog is contained and shown as a closable error dialog.
 */
export function DrawerOrModal(props: DrawerOrModalProps) {
  const { label, requestClose, open } = props;
  return (
    <DialogErrorBoundary label={label ?? 'This dialog'} onClose={requestClose} resetKeys={[open]}>
      <DrawerOrModalContent {...props} />
    </DialogErrorBoundary>
  );
}
