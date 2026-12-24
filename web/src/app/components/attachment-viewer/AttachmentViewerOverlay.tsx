import React, { ReactNode, useMemo } from 'react';
import { Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from '../OverlayCenter';
import { DialogTrap } from '../DialogTrap';
import { ModalWide } from '../../styles/Modal.css';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { AttachmentViewerOverlayRoot } from './AttachmentViewerOverlay.css';
import { FullScreenView } from '../FullScreenView';
import { FrameWaitingContext, LazyFrameWaiting } from '../lazy-part';

// Matches each viewer's own compact-controls breakpoint, so the chrome and the
// surrounding frame switch to their mobile form together.
const ATTACHMENT_VIEWER_FULLSCREEN_QUERY = '(max-width: 750px), (hover: none), (pointer: coarse)';

type AttachmentViewerOverlayProps = {
  open: boolean;
  requestClose: () => void;
  /**
   * Whoever opened the viewer handles Back for it all along, as the file
   * viewers do; otherwise the viewer does once its code has loaded, and the
   * frame does while it loads.
   */
  openerHandlesBack?: boolean;
  children: ReactNode;
};

/**
 * Shared frame for full-window attachment viewers (image, text, PDF). On desktop
 * it's a centered wide modal you can click outside to dismiss. On mobile/touch it
 * becomes a full-viewport view laid on top (like Discord's image view): no
 * centered modal, no surrounding scrim border to accidentally tap, dismissed only
 * via the in-viewer close control or the Android back button (wired up by each
 * viewer through useModalHistoryClose).
 *
 * The frame shows at once, before a viewer's code has loaded, and Escape or a
 * click outside closes it while it waits. Full screen, where neither exists, it
 * has a close control while it waits and handles Back (`LazyFrameWaiting`).
 */
export function AttachmentViewerOverlay({
  open,
  requestClose,
  openerHandlesBack = false,
  children,
}: AttachmentViewerOverlayProps) {
  const fullScreen = useMediaQuery(ATTACHMENT_VIEWER_FULLSCREEN_QUERY);
  const waiting = useMemo(
    () => (
      <LazyFrameWaiting
        historyScope={openerHandlesBack ? undefined : 'attachment-viewer-loading'}
        requestClose={requestClose}
      />
    ),
    [openerHandlesBack, requestClose]
  );

  if (fullScreen) {
    return open ? (
      <FullScreenView
        scope="attachment-viewer"
        label="Attachment"
        variant="Surface"
        requestClose={requestClose}
        manageHistory={false}
        startAtFrame
      >
        <FrameWaitingContext.Provider value={waiting}>{children}</FrameWaitingContext.Provider>
      </FullScreenView>
    ) : null;
  }

  return (
    <Overlay open={open} backdrop={<OverlayBackdrop />} className={AttachmentViewerOverlayRoot}>
      <OverlayCenter>
        <DialogTrap
          requestClose={requestClose}
          startAtFrame
          focusTrapOptions={{
            // No "outside" exists when the viewer fills the viewport, and we
            // don't want an edge tap to count as one on touch devices.
            clickOutsideDeactivates: !fullScreen,
          }}
        >
          <Modal
            className={ModalWide}
            size="500"
            onContextMenu={(evt: React.MouseEvent<HTMLDivElement>) => evt.stopPropagation()}
          >
            {children}
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
