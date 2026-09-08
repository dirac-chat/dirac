import React, { ReactNode, useEffect } from 'react';
import { Box, Chip, Icon, IconButton, Icons, Spinner, Text, color, config, toRem } from 'folds';
import { UploadCard, UploadCardError, UploadCardProgress } from './UploadCard';
import { UploadStatus, UploadSuccess, useBindUploadAtom } from '../../state/upload';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { TUploadContent } from '../../utils/matrix';
import { bytesToSize, getFileTypeIcon } from '../../utils/common';
import { getFileName } from '../../utils/fileName';
import {
  roomUploadAtomFamily,
  TUploadItem,
  TUploadMetadata,
} from '../../state/room/roomInputDrafts';
import { useObjectURL } from '../../hooks/useObjectURL';
import { useMediaConfig } from '../../hooks/useMediaConfig';

type PreviewImageProps = {
  fileItem: TUploadItem;
};
function PreviewImage({ fileItem }: PreviewImageProps) {
  const { originalFile, metadata } = fileItem;
  const fileUrl = useObjectURL(originalFile);

  return (
    <img
      style={{
        objectFit: 'contain',
        width: '100%',
        height: toRem(152),
        filter: metadata.markedAsSpoiler ? 'blur(44px)' : undefined,
      }}
      alt={getFileName(originalFile)}
      src={fileUrl}
    />
  );
}

type PreviewVideoProps = {
  fileItem: TUploadItem;
};
function PreviewVideo({ fileItem }: PreviewVideoProps) {
  const { originalFile, metadata } = fileItem;
  const fileUrl = useObjectURL(originalFile);

  return (
    // eslint-disable-next-line jsx-a11y/media-has-caption
    <video
      style={{
        objectFit: 'contain',
        width: '100%',
        height: toRem(152),
        filter: metadata.markedAsSpoiler ? 'blur(44px)' : undefined,
      }}
      src={fileUrl}
    />
  );
}

type MediaPreviewProps = {
  fileItem: TUploadItem;
  onSpoiler: (marked: boolean) => void;
  children: ReactNode;
};
function MediaPreview({ fileItem, onSpoiler, children }: MediaPreviewProps) {
  const { originalFile, metadata } = fileItem;
  const fileUrl = useObjectURL(originalFile);

  return fileUrl ? (
    <Box
      style={{
        borderRadius: config.radii.R300,
        overflow: 'hidden',
        backgroundColor: 'black',
        position: 'relative',
      }}
    >
      {children}
      <Box
        justifyContent="End"
        style={{
          position: 'absolute',
          bottom: config.space.S100,
          left: config.space.S100,
          right: config.space.S100,
        }}
      >
        <Chip
          variant={metadata.markedAsSpoiler ? 'Warning' : 'Secondary'}
          fill="Soft"
          radii="Pill"
          aria-pressed={metadata.markedAsSpoiler}
          before={<Icon src={Icons.EyeBlind} size="50" />}
          onClick={() => onSpoiler(!metadata.markedAsSpoiler)}
        >
          <Text size="B300">Spoiler</Text>
        </Chip>
      </Box>
    </Box>
  ) : null;
}

type UploadCardRendererProps = {
  isEncrypted?: boolean;
  fileItem: TUploadItem;
  setMetadata: (fileItem: TUploadItem, metadata: TUploadMetadata) => void;
  onRemove: (file: TUploadContent) => void;
  onComplete?: (upload: UploadSuccess) => void;
  onToggleCompression?: (id: string) => void;
  onRescueCompression?: (id: string) => void;
};
export function UploadCardRenderer({
  isEncrypted,
  fileItem,
  setMetadata,
  onRemove,
  onComplete,
  onToggleCompression,
  onRescueCompression,
}: UploadCardRendererProps) {
  const mx = useMatrixClient();
  const mediaConfig = useMediaConfig();
  const allowSize = mediaConfig['m.upload.size'] || Infinity;

  const uploadAtom = roomUploadAtomFamily(fileItem.file);
  const { metadata, compression } = fileItem;
  const { upload, startUpload, cancelUpload } = useBindUploadAtom(mx, uploadAtom, isEncrypted);
  const { file } = upload;
  const fileSizeExceeded = file.size >= allowSize;
  const held = compression?.held === true;
  const isHeicConvert = compression?.classification.format === 'heic';
  let heldStatusText = 'Preparing image…';
  if (compression?.status === 'compressing') {
    heldStatusText = isHeicConvert ? 'Converting HEIC…' : 'Compressing…';
  } else if (compression?.zone === 'ask') {
    heldStatusText = 'Waiting for your choice…';
  }

  if (upload.status === UploadStatus.Idle && !fileSizeExceeded && !held) {
    startUpload();
  }

  const handleSpoiler = (marked: boolean) => {
    setMetadata(fileItem, { ...metadata, markedAsSpoiler: marked });
  };

  const removeUpload = () => {
    cancelUpload();
    onRemove(file);
  };

  useEffect(() => {
    if (upload.status === UploadStatus.Success) {
      onComplete?.(upload);
    }
  }, [upload, onComplete]);

  return (
    <UploadCard
      radii="300"
      before={<Icon src={getFileTypeIcon(Icons, file.type)} />}
      after={
        <>
          {upload.status === UploadStatus.Error && (
            <Chip
              as="button"
              onClick={startUpload}
              aria-label="Retry Upload"
              variant="Critical"
              radii="Pill"
              outlined
            >
              <Text size="B300">Retry</Text>
            </Chip>
          )}
          <IconButton
            onClick={removeUpload}
            aria-label="Cancel Upload"
            variant="SurfaceVariant"
            radii="Pill"
            size="300"
          >
            <Icon src={Icons.Cross} size="200" />
          </IconButton>
        </>
      }
      bottom={
        <>
          {fileItem.originalFile.type.startsWith('image') && (
            <MediaPreview fileItem={fileItem} onSpoiler={handleSpoiler}>
              <PreviewImage fileItem={fileItem} />
            </MediaPreview>
          )}
          {fileItem.originalFile.type.startsWith('video') && (
            <MediaPreview fileItem={fileItem} onSpoiler={handleSpoiler}>
              <PreviewVideo fileItem={fileItem} />
            </MediaPreview>
          )}
          {upload.status === UploadStatus.Idle && !fileSizeExceeded && !held && (
            <UploadCardProgress sentBytes={0} totalBytes={file.size} />
          )}
          {held && (
            <Box alignItems="Center" gap="200">
              <Spinner size="100" variant="Secondary" />
              <Text size="T200" priority="300">
                {heldStatusText}
              </Text>
            </Box>
          )}
          {!held && compression?.undoable && (
            <Box alignItems="Center" gap="200" wrap="Wrap">
              <Box shrink="No">
                <Chip
                  as="button"
                  variant="Secondary"
                  fill="Soft"
                  radii="Pill"
                  onClick={() => onToggleCompression?.(fileItem.id)}
                  before={<Icon size="50" src={Icons.ArrowRight} />}
                >
                  <Text size="B300" truncate>
                    {/* eslint-disable-next-line no-nested-ternary */}
                    {isHeicConvert
                      ? compression.variant === 'compressed'
                        ? 'Send as file'
                        : 'Convert to JPEG'
                      : compression.variant === 'compressed'
                      ? 'Undo compression'
                      : 'Compress'}
                  </Text>
                </Chip>
              </Box>
              {compression.variant === 'compressed' && compression.compressedSize ? (
                <Text size="T200" priority="300">
                  {isHeicConvert
                    ? `Converted HEIC → JPEG · ${bytesToSize(compression.originalSize)} → ${bytesToSize(
                        compression.compressedSize
                      )}`
                    : `Compressed · ${bytesToSize(compression.originalSize)} → ${bytesToSize(
                        compression.compressedSize
                      )}`}
                </Text>
              ) : (
                <Text size="T200" priority="300">
                  {/* eslint-disable-next-line no-nested-ternary */}
                  {isHeicConvert
                    ? `Original HEIC · ${bytesToSize(compression.originalSize)} · sends as file`
                    : compression.compressedSize
                    ? `Original · ${bytesToSize(compression.originalSize)} (→ ${bytesToSize(
                        compression.compressedSize
                      )} if compressed)`
                    : `Original · ${bytesToSize(compression.originalSize)}`}
                </Text>
              )}
            </Box>
          )}
          {upload.status === UploadStatus.Idle && fileSizeExceeded && compression && !held && (
            <Chip
              as="button"
              variant="Primary"
              radii="Pill"
              onClick={() => onRescueCompression?.(fileItem.id)}
            >
              <Text size="B300">Compress to send</Text>
            </Chip>
          )}
          {upload.status === UploadStatus.Loading && (
            <UploadCardProgress sentBytes={upload.progress.loaded} totalBytes={file.size} />
          )}
          {upload.status === UploadStatus.Error && (
            <UploadCardError>
              <Text size="T200">{upload.error.message}</Text>
            </UploadCardError>
          )}
          {(fileItem.animatedThumbnail.status === 'queued' ||
            fileItem.animatedThumbnail.status === 'detecting' ||
            fileItem.animatedThumbnail.status === 'generating') && (
            <Text size="T200">Preparing animated thumbnail...</Text>
          )}
          {upload.status === UploadStatus.Idle && fileSizeExceeded && (
            <UploadCardError>
              <Text size="T200">
                The file size exceeds the limit. Maximum allowed size is{' '}
                <b>{bytesToSize(allowSize)}</b>, but the uploaded file is{' '}
                <b>{bytesToSize(file.size)}</b>.
              </Text>
            </UploadCardError>
          )}
        </>
      }
    >
      <Text size="H6" truncate>
        {getFileName(file)}
      </Text>
      {upload.status === UploadStatus.Success && (
        <Icon style={{ color: color.Success.Main }} src={Icons.Check} size="100" />
      )}
    </UploadCard>
  );
}
