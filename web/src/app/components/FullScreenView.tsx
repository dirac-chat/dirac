import React, { ComponentProps, ReactNode } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  Icon,
  IconButton,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
} from 'folds';
import { Page, PageHeader } from './page';
import { ModalFullScreen } from '../styles/Modal.css';
import { useModalHistoryClose } from '../hooks/useModalHistoryClose';
import { stopPropagation } from '../utils/keyboard';
import {
  drawerAwareAllowOutsideClick,
  drawerAwareClickOutsideDeactivates,
} from './drawer/focusTrap';
import { useHasOpenDrawer } from './drawer/useHasOpenDrawer';

type FullScreenViewProps = {
  /** Omit when the content provides its own header. */
  title?: string;
  scope: string;
  requestClose: () => void;
  children: ReactNode;
  focusTrapOptions?: ComponentProps<typeof FocusTrap>['focusTrapOptions'];
};

/** Mobile page presentation shared by search and navigation prompts. */
export function FullScreenView({
  title,
  scope,
  requestClose,
  children,
  focusTrapOptions,
}: FullScreenViewProps) {
  const hasOpenDrawer = useHasOpenDrawer();
  useModalHistoryClose(scope, requestClose);

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          paused={hasOpenDrawer}
          focusTrapOptions={{
            initialFocus: false,
            returnFocusOnDeactivate: false,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
            ...focusTrapOptions,
            clickOutsideDeactivates: (event) => {
              if (!drawerAwareClickOutsideDeactivates(event)) return false;
              const option = focusTrapOptions?.clickOutsideDeactivates ?? true;
              return typeof option === 'function' ? option(event) : option;
            },
            allowOutsideClick: (event) => {
              if (drawerAwareAllowOutsideClick(event)) return true;
              const option = focusTrapOptions?.allowOutsideClick ?? false;
              return typeof option === 'function' ? option(event) : option;
            },
          }}
        >
          <Modal className={ModalFullScreen} size="500" variant="Background">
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
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
