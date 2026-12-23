import React, { ReactNode, useEffect, useLayoutEffect, useRef, useState } from 'react';
import {
  Badge,
  Box,
  Chip,
  Icon,
  IconButton,
  Icons,
  Spinner,
  Text,
  color,
  config,
  toRem,
} from 'folds';
import { combine } from '@atlaskit/pragmatic-drag-and-drop/utils/combine';
import {
  draggable,
  dropTargetForElements,
} from '@atlaskit/pragmatic-drag-and-drop/adapter/element-adapter';
import { attachClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/attach-closest-edge';
import { extractClosestEdge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/closest-edge/extract-closest-edge';
import type { Edge } from '@atlaskit/pragmatic-drag-and-drop-hitbox/types';
import { UploadCard, UploadCardError, UploadCardProgress } from './UploadCard';
import * as css from './UploadCard.css';
import { UPLOAD_ITEM_DRAG_TYPE, UploadItemDragData, isUploadItemDragData } from './reorder';
import { UploadStatus, UploadSuccess, useBindUploadAtom } from '../../state/upload';
import { TUploadContent } from '../../utils/matrix';
import { bytesToSize, getFileTypeIcon } from '../../utils/common';
import { getFileName } from '../../utils/fileName';
import {
  roomUploadAtomFamily,
  TUploadItem,
  TUploadMetadata,
} from '../../state/room/roomInputDrafts';
import { useMediaConfig } from '../../hooks/useMediaConfig';
import { useFilePreview } from '../../hooks/useFilePreview';
import { isRunningAnimatedThumbnailPrep } from '../../utils/media/animatedThumbnailPolicy';

// Six-dot grip in folds' own icon idiom (the 4x4 squares of Icons.VerticalDots,
// doubled up): the universal "drag me" affordance, which the vertical-dots
// glyph is not - that reads as an overflow menu.
function GripIcon() {
  return (
    <>
      <rect x="7" y="3" width="4" height="4" fill="currentColor" />
      <rect x="13" y="3" width="4" height="4" fill="currentColor" />
      <rect x="7" y="10" width="4" height="4" fill="currentColor" />
      <rect x="13" y="10" width="4" height="4" fill="currentColor" />
      <rect x="7" y="17" width="4" height="4" fill="currentColor" />
      <rect x="13" y="17" width="4" height="4" fill="currentColor" />
    </>
  );
}

type MediaPreviewProps = {
  fileItem: TUploadItem;
  onSpoiler: (marked: boolean) => void;
  children: ReactNode;
};
function MediaPreview({ fileItem, onSpoiler, children }: MediaPreviewProps) {
  const { metadata } = fileItem;

  return (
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
  );
}

type PreviewMediaProps = {
  fileItem: TUploadItem;
  onSpoiler: (marked: boolean) => void;
};
/**
 * The picture of a staged image or video: an image drawn from the file, or
 * for a HEIC (which the webview can't draw) decoded small first; a video's
 * still (Android draws nothing of a video that has not played). A quiet
 * placeholder shows meanwhile. What can't be drawn shows no picture, never a
 * broken one: the card names the file above it.
 */
function PreviewMedia({ fileItem, onSpoiler }: PreviewMediaProps) {
  const { originalFile, metadata } = fileItem;
  const { preview, onError } = useFilePreview(originalFile, 640);
  const video = originalFile.type.startsWith('video');
  // A video without a still can be marked as a spoiler all the same.
  if (preview.state === 'none' && !video) return null;

  return (
    <MediaPreview fileItem={fileItem} onSpoiler={onSpoiler}>
      {preview.state === 'image' && (
        <img
          style={{
            objectFit: 'contain',
            width: '100%',
            height: toRem(152),
            display: 'block',
            filter: metadata.markedAsSpoiler ? 'blur(44px)' : undefined,
          }}
          alt={getFileName(originalFile)}
          src={preview.url}
          onError={onError}
          data-testid="upload-card-preview"
        />
      )}
      {preview.state === 'image' && video && (
        <Box
          alignItems="Center"
          justifyContent="Center"
          aria-hidden
          style={{
            position: 'absolute',
            inset: 0,
            color: 'white',
            filter: 'drop-shadow(0 0 3px rgba(0, 0, 0, 0.6))',
            pointerEvents: 'none',
          }}
        >
          <Icon size="400" src={Icons.Play} filled />
        </Box>
      )}
      {preview.state === 'none' && (
        <Box
          alignItems="Center"
          justifyContent="Center"
          style={{ width: '100%', height: toRem(152), color: 'white' }}
          data-testid="upload-card-no-preview"
        >
          <Icon size="400" src={Icons.VideoCamera} />
        </Box>
      )}
      {preview.state === 'loading' && (
        <Box
          alignItems="Center"
          justifyContent="Center"
          style={{ width: '100%', height: toRem(152) }}
          aria-busy
          data-testid="upload-card-preview-loading"
        >
          <Spinner size="200" variant="Secondary" />
        </Box>
      )}
    </MediaPreview>
  );
}

type UploadCardRendererProps = {
  isEncrypted?: boolean;
  fileItem: TUploadItem;
  setMetadata: (fileItem: TUploadItem, metadata: TUploadMetadata) => void;
  onRemove: (file: TUploadContent) => void;
  onComplete?: (upload: UploadSuccess) => void;
  onToggleCompression?: (id: string) => void;
  onRescueCompression?: (id: string) => void;
  // Position in the send order (0-based) and the number of staged files. With
  // two or more, the card shows its ordinal and — given `onMove` — a drag
  // handle that also takes ArrowUp/ArrowDown when focused.
  index?: number;
  count?: number;
  onMove?: (itemId: string, toIndex: number) => void;
};
export function UploadCardRenderer({
  isEncrypted,
  fileItem,
  setMetadata,
  onRemove,
  onComplete,
  onToggleCompression,
  onRescueCompression,
  index,
  count,
  onMove,
}: UploadCardRendererProps) {
  const mediaConfig = useMediaConfig();
  const allowSize = mediaConfig['m.upload.size'] || Infinity;

  const uploadAtom = roomUploadAtomFamily(fileItem.file);
  const { metadata, compression } = fileItem;
  const { upload, startUpload, cancelUpload } = useBindUploadAtom(uploadAtom, isEncrypted);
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

  // A staged file goes nowhere until the message is sent: the backend's send
  // queue uploads it then, and the timeline shows how far it got.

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

  const ordered = index !== undefined && count !== undefined && count > 1;
  const canReorder = ordered && onMove !== undefined;
  const rootRef = useRef<HTMLDivElement>(null);
  const handleRef = useRef<HTMLButtonElement>(null);
  const moveUpRef = useRef<HTMLButtonElement>(null);
  const moveDownRef = useRef<HTMLButtonElement>(null);
  // A move that lands the card at either end disables the button that was just
  // pressed, and browsers drop focus from a button that becomes disabled — so
  // hand it to the opposite button once the re-render has enabled it. On coarse
  // pointers the buttons are the only reorder control, so this is the whole
  // keyboard story there.
  const [refocus, setRefocus] = useState<'up' | 'down'>();
  useLayoutEffect(() => {
    if (!refocus) return;
    (refocus === 'up' ? moveUpRef : moveDownRef).current?.focus();
    setRefocus(undefined);
  }, [refocus]);

  const handleMove = (evt: React.MouseEvent<HTMLButtonElement>, direction: -1 | 1) => {
    if (index === undefined || count === undefined) return;
    const toIndex = index + direction;
    onMove?.(fileItem.id, toIndex);
    if (document.activeElement !== evt.currentTarget) return;
    if (direction === -1 && toIndex === 0) setRefocus('down');
    if (direction === 1 && toIndex === count - 1) setRefocus('up');
  };
  const [dragging, setDragging] = useState(false);
  const [dropEdge, setDropEdge] = useState<Edge | null>(null);

  useEffect(() => {
    const root = rootRef.current;
    const handle = handleRef.current;
    if (!canReorder || index === undefined || !root || !handle) return undefined;
    const data: UploadItemDragData = { type: UPLOAD_ITEM_DRAG_TYPE, itemId: fileItem.id, index };
    return combine(
      draggable({
        element: root,
        dragHandle: handle,
        getInitialData: () => ({ ...data }),
        onDragStart: () => setDragging(true),
        onDrop: () => setDragging(false),
      }),
      dropTargetForElements({
        element: root,
        canDrop: ({ source }) =>
          isUploadItemDragData(source.data) && source.data.itemId !== fileItem.id,
        getData: ({ input, element }) =>
          attachClosestEdge({ ...data }, { input, element, allowedEdges: ['top', 'bottom'] }),
        onDrag: ({ self }) => setDropEdge(extractClosestEdge(self.data)),
        onDragLeave: () => setDropEdge(null),
        onDrop: () => setDropEdge(null),
      })
    );
  }, [canReorder, fileItem.id, index]);

  const handleReorderKey = (evt: React.KeyboardEvent<HTMLButtonElement>) => {
    if (!onMove || index === undefined || count === undefined) return;
    if (evt.key === 'ArrowUp' && index > 0) {
      evt.preventDefault();
      onMove(fileItem.id, index - 1);
    } else if (evt.key === 'ArrowDown' && index < count - 1) {
      evt.preventDefault();
      onMove(fileItem.id, index + 1);
    }
  };

  return (
    <div
      ref={rootRef}
      role="group"
      aria-label={getFileName(file)}
      className={css.UploadCardReorderTarget}
      data-dragging={dragging ? 'true' : undefined}
      data-drop-edge={dropEdge ?? undefined}
    >
      <UploadCard
        radii="300"
        before={
          <>
            {ordered && (
              <Badge
                className={css.UploadCardOrdinal}
                variant="Secondary"
                fill="Solid"
                radii="Pill"
                title="Position in the send order"
              >
                <Text size="L400">{(index ?? 0) + 1}</Text>
              </Badge>
            )}
            <Icon src={getFileTypeIcon(Icons, file.type)} />
          </>
        }
        after={
          <>
            {canReorder && index !== undefined && count !== undefined && (
              <>
                <IconButton
                  ref={moveUpRef}
                  onClick={(evt) => handleMove(evt, -1)}
                  disabled={index === 0}
                  aria-label="Move up"
                  title="Move up"
                  variant="SurfaceVariant"
                  radii="Pill"
                  size="300"
                >
                  <Icon src={Icons.ChevronTop} size="200" />
                </IconButton>
                <IconButton
                  ref={moveDownRef}
                  onClick={(evt) => handleMove(evt, 1)}
                  disabled={index === count - 1}
                  aria-label="Move down"
                  title="Move down"
                  variant="SurfaceVariant"
                  radii="Pill"
                  size="300"
                >
                  <Icon src={Icons.ChevronBottom} size="200" />
                </IconButton>
                <IconButton
                  ref={handleRef}
                  className={css.UploadCardDragHandle}
                  onKeyDown={handleReorderKey}
                  aria-label="Drag to reorder"
                  title="Drag to reorder, or focus and use the arrow keys"
                  variant="SurfaceVariant"
                  radii="Pill"
                  size="300"
                >
                  <Icon src={GripIcon} size="200" />
                </IconButton>
              </>
            )}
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
            {(fileItem.originalFile.type.startsWith('image') ||
              fileItem.originalFile.type.startsWith('video') ||
              compression?.classification.format === 'heic') && (
              <PreviewMedia fileItem={fileItem} onSpoiler={handleSpoiler} />
            )}
            {upload.status === UploadStatus.Idle && !fileSizeExceeded && !held && (
              <Text size="T200" priority="300">
                {bytesToSize(file.size)}
              </Text>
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
                      ? `Converted HEIC → JPEG · ${bytesToSize(
                          compression.originalSize
                        )} → ${bytesToSize(compression.compressedSize)}`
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
            {upload.status === UploadStatus.Idle &&
              fileSizeExceeded &&
              compression &&
              !held &&
              compression.status !== 'failed' && (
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
            {/* Only for a picture known to be animated: a still one is never prepared. */}
            {fileItem.animatedImage?.animated &&
              isRunningAnimatedThumbnailPrep(fileItem.animatedThumbnail) && (
                <Text size="T200">Preparing animated thumbnail...</Text>
              )}
            {upload.status === UploadStatus.Idle && fileSizeExceeded && (
              <UploadCardError>
                <Text size="T200">
                  The file size exceeds the limit. Maximum allowed size is{' '}
                  <b>{bytesToSize(allowSize)}</b>, but the uploaded file is{' '}
                  <b>{bytesToSize(file.size)}</b>.
                  {compression?.status === 'failed' && ' This device can’t compress it.'}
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
    </div>
  );
}
