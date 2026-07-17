import React, { useEffect, useMemo } from 'react';
import FocusTrap from 'focus-trap-react';
import {
  Box,
  config,
  Icon,
  IconButton,
  Icons,
  Modal,
  Overlay,
  OverlayBackdrop,
  OverlayCenter,
  Text,
} from 'folds';
import { Search, SearchContent } from '../search';
import { Page, PageHeader } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useModalHistoryClose } from '../../hooks/useModalHistoryClose';
import { stopPropagation } from '../../utils/keyboard';
import { ModalFullScreen } from '../../styles/Modal.css';
import { PendingShare } from './stageShare';

function SharePreview({ share }: { share: PendingShare }) {
  const imageUrls = useMemo(
    () =>
      share.files
        .filter((f) => f.type.startsWith('image/'))
        .slice(0, 4)
        .map((f) => URL.createObjectURL(f)),
    [share]
  );
  useEffect(() => () => imageUrls.forEach((url) => URL.revokeObjectURL(url)), [imageUrls]);

  const { files, text } = share;
  const headIcon = files.length > 0 ? Icons.File : Icons.Link;
  const summary =
    files.length > 0
      ? `Share ${files.length} ${files.length > 1 ? 'files' : 'file'}`
      : 'Share text';

  const nonImageNames = files.filter((f) => !f.type.startsWith('image/')).map((f) => f.name);

  return (
    <Box direction="Column" gap="200" style={{ padding: config.space.S400 }}>
      <Box alignItems="Center" gap="200">
        <Icon size="100" src={headIcon} />
        <Text size="L400">{summary}</Text>
      </Box>
      {imageUrls.length > 0 && (
        <Box gap="200" wrap="Wrap">
          {imageUrls.map((url) => (
            <img
              key={url}
              src={url}
              alt=""
              style={{
                width: 56,
                height: 56,
                objectFit: 'cover',
                borderRadius: config.radii.R300,
              }}
            />
          ))}
        </Box>
      )}
      {nonImageNames.length > 0 && (
        <Text size="T200" priority="300" truncate>
          {nonImageNames.join(', ')}
        </Text>
      )}
      {text && (
        <Text size="T200" priority="300" truncate>
          {text}
        </Text>
      )}
    </Box>
  );
}

const SHARE_PLACEHOLDER = 'Share to room or DM…';

type SharePickerProps = {
  share: PendingShare;
  requestClose: () => void;
  onSelectRoom: (roomId: string, isSpace: boolean) => void;
};

/**
 * Destination picker for a received share.
 *
 * Desktop & tablet keep the compact centered quick-search modal. On the mobile
 * viewport it presents like the settings surfaces: an edge-to-edge full-screen
 * view with a page header, dismissed by the close button or the Android
 * hardware back button.
 */
export function SharePicker({ share, requestClose, onSelectRoom }: SharePickerProps) {
  const screenSize = useScreenSizeContext();
  const mobile = screenSize === ScreenSize.Mobile;

  // Hardware back closes the picker (self-gated to the mobile/touch history
  // media query, same semantics as the settings surfaces).
  useModalHistoryClose('share-picker', requestClose);

  if (!mobile) {
    return (
      <Search
        requestClose={requestClose}
        onSelectRoom={onSelectRoom}
        placeholder={SHARE_PLACEHOLDER}
        header={<SharePreview share={share} />}
      />
    );
  }

  return (
    <Overlay open backdrop={<OverlayBackdrop />}>
      <OverlayCenter>
        <FocusTrap
          focusTrapOptions={{
            // No initial focus on mobile — focusing the search input would pop
            // the soft keyboard over the room list before the user can see it.
            initialFocus: false,
            clickOutsideDeactivates: true,
            onDeactivate: requestClose,
            escapeDeactivates: stopPropagation,
          }}
        >
          <Modal className={ModalFullScreen} size="500" variant="Background">
            <Page>
              <PageHeader outlined={false}>
                <Box grow="Yes" alignItems="Center" gap="200">
                  <Box grow="Yes">
                    <Text size="H3" truncate>
                      Share
                    </Text>
                  </Box>
                  <Box shrink="No">
                    <IconButton onClick={requestClose} variant="Surface">
                      <Icon src={Icons.Cross} />
                    </IconButton>
                  </Box>
                </Box>
              </PageHeader>
              <SearchContent
                requestClose={requestClose}
                onSelectRoom={onSelectRoom}
                placeholder={SHARE_PLACEHOLDER}
                header={<SharePreview share={share} />}
              />
            </Page>
          </Modal>
        </FocusTrap>
      </OverlayCenter>
    </Overlay>
  );
}
