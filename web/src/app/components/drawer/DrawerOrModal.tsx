import React, { ComponentProps, ReactElement, ReactNode } from 'react';
import { Dialog, Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from '../OverlayCenter';
import { DialogTrap, DialogTrapOptions } from '../DialogTrap';

import { Drawer } from './Drawer';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { mobileOrTablet } from '../../utils/user-agent';
import { FullScreenView } from '../FullScreenView';
import { stopPropagation } from '../../utils/keyboard';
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
  /** For a dialog that may not close at any time. */
  focusTrapOptions?: DialogTrapOptions;
  /** See `DialogTrap`. */
  startAtFrame?: boolean;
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
  startAtFrame,
  label,
  modalSize = '300',
  modalVariant = 'Surface',
  modalFlexHeight = false,
  forceDrawer = false,
  drawerMaxWidth,
}: DrawerOrModalProps) {
  const screenSize = useScreenSizeContext();
  const useDrawer = useFrameAsOpened(
    forceDrawer || screenSize === ScreenSize.Mobile || mobileOrTablet(),
    open
  );

  if (useDrawer) {
    const escapeOption = focusTrapOptions?.escapeDeactivates;
    if (mobilePresentation === 'fullscreen') {
      return open ? (
        <FullScreenView
          label={label}
          scope={scope}
          requestClose={requestClose}
          startAtFrame={startAtFrame}
          escapeCloses={escapeOption ?? stopPropagation}
          boxed={mobileOrTablet() ? undefined : modalSize}
          fits={modalFlexHeight}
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
        startAtFrame={startAtFrame}
      >
        {children}
      </Drawer>
    );
  }

  let desktopView = children;
  if (!desktopContent) {
    desktopView = dialog ? (
      <Dialog variant={modalVariant}>{children}</Dialog>
    ) : (
      <Modal variant={modalVariant} size={modalSize} flexHeight={modalFlexHeight}>
        {children}
      </Modal>
    );
  }

  return (
    <Overlay open={open} backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <DialogTrap
          requestClose={requestClose}
          startAtFrame={startAtFrame}
          focusTrapOptions={focusTrapOptions}
        >
          {desktopView as ReactElement}
        </DialogTrap>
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
