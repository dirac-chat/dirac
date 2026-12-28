import React, { ReactNode, Suspense } from 'react';
import classNames from 'classnames';
import { Modal, Overlay, OverlayBackdrop } from 'folds';
import { OverlayCenter } from '../OverlayCenter';
import { DialogTrap } from '../DialogTrap';
import { ModalFullScreen, ModalWide } from '../../styles/Modal.css';
import { useFrameAsOpened } from '../../hooks/useFrameAsOpened';
import { useMediaQuery } from '../../hooks/useMediaQuery';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AttachmentViewerOverlayRoot, Whole } from './AttachmentViewerOverlay.css';
import { FullScreenView } from '../FullScreenView';
import { LazyFrameWaiting } from '../lazy-part';

// Matches each viewer's own compact-controls breakpoint, so the chrome and the
// surrounding frame switch to their mobile form together.
const TOUCH_QUERY = '(hover: none), (pointer: coarse)';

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
 * In a window made wider or narrower while it is open only its look changes: the
 * picture keeps its zoom, the document its page (`useFrameAsOpened`).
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
  const narrow = useScreenSizeContext() === ScreenSize.Mobile;
  const touch = useMediaQuery(TOUCH_QUERY);
  const asPage = useFrameAsOpened(narrow || touch, open);

  if (asPage) {
    return open ? (
      <FullScreenView
        scope="attachment-viewer"
        label="Attachment"
        variant="Surface"
        requestClose={requestClose}
        manageHistory={false}
        startAtFrame
        boxed={touch ? undefined : 'wide'}
        closesBeside={!narrow && !touch}
      >
        <Suspense
          fallback={
            <LazyFrameWaiting
              historyScope={openerHandlesBack ? undefined : 'attachment-viewer-loading'}
              requestClose={requestClose}
            />
          }
        >
          {children}
        </Suspense>
      </FullScreenView>
    ) : null;
  }

  return (
    <Overlay open={open} backdrop={<OverlayBackdrop />} className={AttachmentViewerOverlayRoot}>
      <OverlayCenter>
        <DialogTrap requestClose={requestClose} startAtFrame>
          <Modal
            className={narrow ? classNames(ModalFullScreen, Whole) : ModalWide}
            size="500"
            onContextMenu={(evt: React.MouseEvent<HTMLDivElement>) => evt.stopPropagation()}
          >
            <Suspense fallback={null}>{children}</Suspense>
          </Modal>
        </DialogTrap>
      </OverlayCenter>
    </Overlay>
  );
}
