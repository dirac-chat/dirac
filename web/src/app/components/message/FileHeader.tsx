import { Badge, Box, Icon, IconButton, Icons, Text, as, toRem } from 'folds';
import React, { ReactNode } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { mimeTypeToExt } from '../../utils/mimeTypes';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { mxcUrlToHttp } from '../../utils/matrix';
import { mediaStableId, shownFileName } from '../../utils/downloadName';
import { useMediaDownload } from '../../hooks/useMediaDownload';

const badgeStyles = { maxWidth: toRem(100) };

type FileDownloadButtonProps = {
  filename: string;
  url: string;
  mimeType: string;
  encInfo?: EncryptedAttachmentInfo;
};
export function FileDownloadButton({ filename, url, mimeType, encInfo }: FileDownloadButtonProps) {
  const mx = useMediaClient();
  const useAuthentication = useMediaAuthentication();
  const startDownload = useMediaDownload();

  const handleDownload = () => {
    const mediaUrl = mxcUrlToHttp(mx, url, useAuthentication);
    if (!mediaUrl) return;
    startDownload({
      src: mediaUrl,
      encInfo,
      mimeType,
      filename,
      stableId: mediaStableId(encInfo, url),
      nameUrl: url,
      kind: 'file',
    });
  };

  return (
    <IconButton
      onClick={handleDownload}
      variant="SurfaceVariant"
      size="300"
      radii="300"
      aria-label="Download"
    >
      <Icon size="100" src={Icons.Download} />
    </IconButton>
  );
}

export type FileHeaderProps = {
  body: string;
  mimeType: string;
  after?: ReactNode;
};
export const FileHeader = as<'div', FileHeaderProps>(({ body, mimeType, after, ...props }, ref) => (
  <Box alignItems="Center" gap="200" grow="Yes" {...props} ref={ref}>
    <Box data-copy="skip" shrink="No">
      <Badge style={badgeStyles} variant="Secondary" radii="Pill">
        <Text size="O400" truncate>
          {mimeTypeToExt(mimeType)}
        </Text>
      </Badge>
    </Box>
    <Box grow="Yes">
      <Text size="T300" truncate>
        {shownFileName(body)}
      </Text>
    </Box>
    {after}
  </Box>
));
