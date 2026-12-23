import React, { ComponentProps, ReactNode } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Modal, Text } from 'folds';
import { Page, PageHeader } from './page';
import { ModalFullScreen } from '../styles/Modal.css';
import { useModalHistoryClose } from '../hooks/useModalHistoryClose';
import * as css from './FullScreenView.css';
import type { DialogTrapOptions } from './DialogTrap';
import { useSheetFocus } from '../hooks/useSheetFocus';
import { DIALOG_FRAME_ATTRIBUTE } from '../utils/dialogFocus';
import { FOCUS_HOLDER_ATTRIBUTE, holdFocus, touchFocusUi } from '../utils/touchFocusGuard';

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
}: FullScreenViewProps) {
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
          onPointerDownOutside={(event) => event.preventDefault()}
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
            className={classNames(ModalFullScreen, css.Frame)}
            size="500"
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
