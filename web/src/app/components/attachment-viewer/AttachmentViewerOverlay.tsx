import React, { ReactNode, Suspense } from 'react';
import { Modal, Overlay, OverlayBackdrop } from 'folds';
import { FocusTrap } from 'focus-trap-react';
import { OverlayCenter } from '../OverlayCenter';
import { ModalWide } from '../../styles/Modal.css';
import { stopPropagation } from '../../utils/keyboard';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { AttachmentViewerOverlayRoot } from './AttachmentViewerOverlay.css';
import { FullScreenView } from '../FullScreenView';

// Matches each viewer's own compact-controls breakpoint, so the chrome and the
// surrounding frame switch to their mobile form together.
const ATTACHMENT_VIEWER_FULLSCREEN_QUERY = '(max-width: 750px), (hover: none), (pointer: coarse)';

type AttachmentViewerOverlayProps = {
  open: boolean;
  requestClose: () => void;
  children: ReactNode;
};

/**
 * Shared frame for full-window attachment viewers (image, text, PDF). On desktop
 * it's a centered wide modal you can click outside to dismiss. On mobile/touch it
 * becomes a full-viewport view laid on top (like Discord's image view): no
 * centered modal, no surrounding scrim border to accidentally tap, dismissed only
 * via the in-viewer close control or the Android back button (wired up by each
 * viewer through useModalHistoryClose).
 */
export function AttachmentViewerOverlay({
  open,
  requestClose,
  children,
}: AttachmentViewerOverlayProps) {
  const fullScreen = useMediaQuery(ATTACHMENT_VIEWER_FULLSCREEN_QUERY);

  if (fullScreen) {
    return open ? (
      <Suspense fallback={null}>
        <FullScreenView
          scope="attachment-viewer"
          label="Attachment"
          variant="Surface"
          requestClose={requestClose}
          manageHistory={false}
        >
          {children}
        </FullScreenView>
      </Suspense>
    ) : null;
  }

  return (
    <Suspense fallback={null}>
      <Overlay open={open} backdrop={<OverlayBackdrop />} className={AttachmentViewerOverlayRoot}>
        <OverlayCenter>
          <FocusTrap
            focusTrapOptions={{
              initialFocus: false,
              onDeactivate: requestClose,
              // No "outside" exists when the viewer fills the viewport, and we
              // don't want an edge tap to count as one on touch devices.
              clickOutsideDeactivates: !fullScreen,
              escapeDeactivates: stopPropagation,
            }}
          >
            <Modal
              className={ModalWide}
              size="500"
              onContextMenu={(evt: React.MouseEvent<HTMLDivElement>) => evt.stopPropagation()}
            >
              {children}
            </Modal>
          </FocusTrap>
        </OverlayCenter>
      </Overlay>
    </Suspense>
  );
}
