import React, { ComponentProps, ReactNode } from 'react';
import { FocusTrap } from 'focus-trap-react';
import * as Dialog from '@radix-ui/react-dialog';
import classNames from 'classnames';
import { Box, Icon, IconButton, Icons, Modal, Text } from 'folds';
import { Page, PageHeader } from './page';
import { ModalFullScreen } from '../styles/Modal.css';
import { useModalHistoryClose } from '../hooks/useModalHistoryClose';
import * as css from './FullScreenView.css';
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
  focusTrapOptions?: ComponentProps<typeof FocusTrap>['focusTrapOptions'];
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
  focusTrapOptions,
}: FullScreenViewProps) {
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
            event.preventDefault();
            // On touch the view takes the focus, so that a text field behind
            // it neither keeps a keyboard up nor raises one on the next tap.
            // Elsewhere the focus stays where it was (on the picture that
            // opened a viewer) and comes back there.
            if (touchFocusUi() && event.currentTarget instanceof HTMLElement) {
              holdFocus(event.currentTarget);
            }
          }}
          onCloseAutoFocus={(event) => event.preventDefault()}
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            const option = focusTrapOptions?.escapeDeactivates ?? true;
            if (!(typeof option === 'function' ? option(event) : option)) event.preventDefault();
            event.stopPropagation();
          }}
        >
          <Modal
            data-mobile-fullscreen
            {...{ [FOCUS_HOLDER_ATTRIBUTE]: '' }}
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
