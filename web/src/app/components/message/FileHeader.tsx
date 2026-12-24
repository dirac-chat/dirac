import { Badge, Box, Icon, IconButton, Icons, Text, as, toRem } from 'folds';
import React, { CSSProperties, ReactNode } from 'react';
import { EncryptedAttachmentInfo } from 'browser-encrypt-attachment';
import { mimeTypeToExt } from '../../utils/mimeTypes';
import { useMediaClient } from '../../hooks/useMediaClient';
import { useMediaAuthentication } from '../../hooks/useMediaAuthentication';
import { mxcUrlToHttp } from '../../utils/matrix';
import { fileNameEnding, mediaStableId, shownFileName } from '../../utils/downloadName';
import { useMeasured } from '../../hooks/useMeasured';
import { useMediaDownload } from '../../hooks/useMediaDownload';

const badgeStyles = { maxWidth: toRem(100) };
const nameStyles: CSSProperties = { display: 'flex', minWidth: 0 };
// The whole name is what is read out and copied.
const endingStyles: CSSProperties = { flexShrink: 0, userSelect: 'none' };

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
    startDownload({
      src: mxcUrlToHttp(mx, url, useAuthentication),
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

const isCut = (line: HTMLElement): boolean =>
  (line.firstElementChild?.scrollWidth ?? 0) > line.clientWidth;

/** The name of a file in one line. Where it is cut, its ending stands after it once more. */
function FileName({ name }: { name: string }) {
  const [cut, lineRef] = useMeasured(isCut);
  const ending = cut && fileNameEnding(name);
  return (
    <Text as="span" size="T300" style={nameStyles} ref={lineRef}>
      <Text as="span" size="Inherit" truncate>
        {name}
      </Text>
      {ending && (
        <span style={endingStyles} data-copy="skip" aria-hidden>
          .{ending}
        </span>
      )}
    </Text>
  );
}

export const FileHeader = as<'div', FileHeaderProps>(({ body, mimeType, after, ...props }, ref) => {
  const name = shownFileName(body);
  return (
    <Box alignItems="Center" gap="200" grow="Yes" {...props} ref={ref}>
      <Box data-copy="skip" shrink="No">
        <Badge style={badgeStyles} variant="Secondary" radii="Pill">
          <Text size="O400" truncate>
            {fileNameEnding(name) ?? mimeTypeToExt(mimeType)}
          </Text>
        </Badge>
      </Box>
      <Box grow="Yes" style={{ minWidth: 0 }}>
        <FileName key={name} name={name} />
      </Box>
      {after}
    </Box>
  );
});
