import React, { ComponentProps, ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Modal, Text } from 'folds';
import { Page, PageHeader } from './page';
import { ModalFullScreen, ModalWide } from '../styles/Modal.css';
import { useModalHistoryClose } from '../hooks/useModalHistoryClose';
import { ScreenSize, useScreenSizeContext } from '../hooks/useScreenSize';
import * as css from './FullScreenView.css';
import type { DialogTrapOptions } from './DialogTrap';
import { useSheetFocus } from '../hooks/useSheetFocus';
import { DIALOG_FRAME_ATTRIBUTE } from '../utils/dialogFocus';
import { FOCUS_HOLDER_ATTRIBUTE, holdFocus, touchFocusUi } from '../utils/touchFocusGuard';

/** How large a box is: as a `Modal`, or as wide as the window lets it be. */
export type BoxSize = NonNullable<ComponentProps<typeof Modal>['size']> | 'wide';

/**
 * The look of a frame that filled a narrow window as it opened, now that the
 * window can have become wide: `boxed` is the box it is there, and `fits` makes
 * that only as high as what is in it.
 */
export const useFrameLook = (boxed?: BoxSize, fits = false) => {
  const narrow = useScreenSizeContext() === ScreenSize.Mobile;
  if (!boxed || narrow) {
    return { size: '500', className: classNames(ModalFullScreen, css.Frame) } as const;
  }
  const size = boxed === 'wide' ? '500' : boxed;
  return {
    size,
    className: classNames(
      css.Frame,
      css.Boxed,
      boxed === 'wide' && ModalWide,
      fits && css.Fits[size]
    ),
  } as const;
};

type FullScreenViewProps = {
  /** Omit when the content provides its own header. */
  title?: string;
  label?: string;
  scope: string;
  requestClose: () => void;
  children: ReactNode;
  variant?: ComponentProps<typeof Modal>['variant'];
  /** Some existing viewers own their history entry in the content. */
  manageHistory?: boolean;
  /** Whether Escape closes it, or what decides that. */
  escapeCloses?: DialogTrapOptions['escapeDeactivates'];
  /** See `DialogTrap`. */
  startAtFrame?: boolean;
  /**
   * For what is a box in a wide window: the size of it, once the window became
   * wide (`useFrameAsOpened`).
   */
  boxed?: BoxSize;
  /** The box is as high as what is in it, as one that was opened in a wide window. */
  fits?: boolean;
  /** Whether a press beside it closes it, where it is a box. */
  closesBeside?: boolean;
};

/** Full-screen presentation sharing Radix's focus and dismissal stack with drawers. */
export function FullScreenView({
  title,
  label,
  scope,
  requestClose,
  children,
  variant = 'Background',
  manageHistory = true,
  escapeCloses = true,
  startAtFrame,
  boxed,
  fits,
  closesBeside = false,
}: FullScreenViewProps) {
  const look = useFrameLook(boxed, fits);
  const focus = useSheetFocus(startAtFrame);
  useModalHistoryClose(scope, requestClose, manageHistory);

  return (
    <Dialog.Root
      open
      onOpenChange={(open) => {
        if (!open) requestClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Content
          asChild
          aria-describedby={undefined}
          onOpenAutoFocus={(event) => {
            // On touch the view takes the focus, so that a text field behind
            // it neither keeps a keyboard up nor raises one on the next tap.
            if (touchFocusUi() && event.currentTarget instanceof HTMLElement) {
              event.preventDefault();
              holdFocus(event.currentTarget);
            } else focus.onOpenAutoFocus(event);
          }}
          onCloseAutoFocus={focus.onCloseAutoFocus}
          onPointerDownOutside={(event) => {
            if (!closesBeside) event.preventDefault();
          }}
          onEscapeKeyDown={(event) => {
            const closes = typeof escapeCloses === 'function' ? escapeCloses(event) : escapeCloses;
            if (!closes) event.preventDefault();
            event.stopPropagation();
          }}
        >
          <Modal
            data-mobile-fullscreen
            {...{ [FOCUS_HOLDER_ATTRIBUTE]: '', [DIALOG_FRAME_ATTRIBUTE]: '' }}
            tabIndex={-1}
            onContextMenu={(event: React.MouseEvent<HTMLDivElement>) => event.stopPropagation()}
            className={look.className}
            size={look.size}
            variant={variant}
          >
            <Dialog.Title className={css.HiddenTitle}>{label ?? title ?? 'View'}</Dialog.Title>
            <Page>
              {title && (
                <PageHeader outlined={false}>
                  <Box grow="Yes" alignItems="Center" gap="200">
                    <Box grow="Yes">
                      <Text size="H3" truncate>
                        {title}
                      </Text>
                    </Box>
                    <Box shrink="No">
                      <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
                        <Icon src={Icons.Cross} />
                      </IconButton>
                    </Box>
                  </Box>
                </PageHeader>
              )}
              {children}
            </Page>
          </Modal>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
