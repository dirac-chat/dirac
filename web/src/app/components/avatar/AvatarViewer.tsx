import React from 'react';
import { Box, Button, Text } from 'folds';
import { useAvatarMedia } from '../../hooks/useAvatarMedia';
import { AttachmentViewerOverlay } from '../attachment-viewer';
import { ImageViewer } from '../image-viewer';
import { useMediaClient } from '../../hooks/useMediaClient';
import { avatarMxc } from '../../utils/media/avatarSource';

export function AvatarViewer({
  source,
  alt,
  requestClose,
}: {
  source: string;
  alt: string;
  requestClose: () => void;
}) {
  const media = useAvatarMedia(source, { original: true, eager: true });
  const mx = useMediaClient();
  const mxc = avatarMxc(mx, source);
  const original = mxc ? mx.mxcUrlToHttp(mxc) : source;
  return (
    <AttachmentViewerOverlay open requestClose={requestClose}>
      {media.error ? (
        <Box direction="Column" gap="300">
          <Text>Unable to load profile picture.</Text>
          <Button onClick={media.retry}>
            <Text>Retry</Text>
          </Button>
          <Button onClick={requestClose}>
            <Text>Close</Text>
          </Button>
        </Box>
      ) : (
        <ImageViewer
          src={media.src ?? ''}
          imageLoading={!media.src}
          alt={alt}
          downloadUrls={original ? [original] : undefined}
          requestClose={requestClose}
        />
      )}
    </AttachmentViewerOverlay>
  );
}
