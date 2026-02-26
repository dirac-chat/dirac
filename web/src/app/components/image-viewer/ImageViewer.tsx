/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import FileSaver from 'file-saver';
import classNames from 'classnames';
import { Box, Chip, Header, Icon, IconButton, Icons, Spinner, Text, as } from 'folds';
import * as css from './ImageViewer.css';
import { useZoom } from '../../hooks/useZoom';
import { usePan } from '../../hooks/usePan';
import { downloadMedia } from '../../utils/matrix';
import { bytesToSize } from '../../utils/common';
import { useMatrixClient } from '../../hooks/useMatrixClient';
import { useSetting } from '../../state/hooks/settings';
import { settingsAtom } from '../../state/settings';

const GALLERY_ITEM_WIDTH = 96;
const GALLERY_ITEM_HEIGHT = 64;
const GALLERY_ITEM_GAP = 8;
const GALLERY_ITEM_SIZE = GALLERY_ITEM_WIDTH + GALLERY_ITEM_GAP;

const formatDimensions = (width?: number, height?: number): string | undefined => {
  if (typeof width !== 'number' || typeof height !== 'number') return undefined;
  return `${width} x ${height}`;
};

const formatTimestamp = (timestamp?: number): string | undefined => {
  if (typeof timestamp !== 'number') return undefined;
  return new Date(timestamp).toLocaleString();
};

export type ImageViewerResolvedImage = {
  src: string;
  ownedSrc: boolean;
};

export type ImageViewerGalleryItem = {
  id: string;
  alt: string;
  thumbnailSrc?: string;
  resolveThumbnail?: () => Promise<ImageViewerResolvedImage | null>;
};

export type ImageViewerMetadata = {
  sourceUrl?: string;
  mimeType?: string;
  sizeBytes?: number;
  width?: number;
  height?: number;
  eventId?: string;
  sentAt?: number;
  encrypted?: boolean;
  hasThumbnail?: boolean;
  thumbnailUrl?: string;
  thumbnailMimeType?: string;
  thumbnailWidth?: number;
  thumbnailHeight?: number;
  thumbnailEncrypted?: boolean;
};

type GalleryThumbnailState = {
  status: 'loading' | 'ready' | 'error';
  src?: string;
  ownedSrc?: boolean;
};

export type ImageViewerProps = {
  alt: string;
  src: string;
  requestClose: () => void;
  metadata?: ImageViewerMetadata;
  canNavigatePrev?: boolean;
  canNavigateNext?: boolean;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  navigationBusy?: boolean;
  galleryItems?: ImageViewerGalleryItem[];
  galleryCurrentId?: string;
  onGalleryItemSelect?: (itemId: string) => void;
};

export const ImageViewer = as<'div', ImageViewerProps>(
  (
    {
      className,
      alt,
      src,
      requestClose,
      metadata,
      canNavigatePrev,
      canNavigateNext,
      onNavigatePrev,
      onNavigateNext,
      navigationBusy,
      galleryItems,
      galleryCurrentId,
      onGalleryItemSelect,
      ...props
    },
    ref
  ) => {
    const mx = useMatrixClient();
    const [showThumbnailGallery, setShowThumbnailGallery] = useSetting(
      settingsAtom,
      'imageViewerThumbnailGallery'
    );
    const [showMetadataPanel, setShowMetadataPanel] = useSetting(
      settingsAtom,
      'imageViewerInfoPanel'
    );
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);
    const { pan, cursor, onMouseDown } = usePan(zoom !== 1);
    const [hoveredNavEdge, setHoveredNavEdge] = useState<'left' | 'right' | null>(null);
    const [busyNavEdge, setBusyNavEdge] = useState<'left' | 'right' | null>(null);
    const [thumbnailStateMap, setThumbnailStateMap] = useState<
      Record<string, GalleryThumbnailState>
    >({});
    const thumbnailStateRef = useRef(thumbnailStateMap);
    thumbnailStateRef.current = thumbnailStateMap;
    const thumbnailLoadRef = useRef<Map<string, Promise<void>>>(new Map());
    const thumbnailObjectUrlsRef = useRef<Map<string, string>>(new Map());
    const galleryScrollRef = useRef<HTMLDivElement>(null);
    const galleryList = useMemo(() => galleryItems ?? [], [galleryItems]);
    const galleryVisible =
      showThumbnailGallery && galleryList.length > 0 && !!onGalleryItemSelect;
    const galleryCurrentIndex = useMemo(
      () =>
        galleryCurrentId
          ? galleryList.findIndex((item) => item.id === galleryCurrentId)
          : -1,
      [galleryCurrentId, galleryList]
    );
    const metadataPanelVisible = showMetadataPanel;
    const metadataRows = useMemo(() => {
      if (!metadataPanelVisible) return [];

      const rows: { key: string; label: string; value: string }[] = [
        { key: 'name', label: 'Name', value: alt },
        { key: 'source', label: 'Source', value: metadata?.sourceUrl ?? src },
      ];
      if (metadata?.mimeType) {
        rows.push({ key: 'mimeType', label: 'MIME Type', value: metadata.mimeType });
      }

      const dimensions = formatDimensions(metadata?.width, metadata?.height);
      if (dimensions) rows.push({ key: 'dimensions', label: 'Dimensions', value: dimensions });

      if (typeof metadata?.sizeBytes === 'number') {
        rows.push({ key: 'size', label: 'File Size', value: bytesToSize(metadata.sizeBytes) });
      }

      if (typeof metadata?.encrypted === 'boolean') {
        rows.push({ key: 'encrypted', label: 'Encrypted', value: metadata.encrypted ? 'Yes' : 'No' });
      }

      if (metadata?.eventId) {
        rows.push({ key: 'eventId', label: 'Event ID', value: metadata.eventId });
      }

      const sentAt = formatTimestamp(metadata?.sentAt);
      if (sentAt) rows.push({ key: 'sentAt', label: 'Sent At', value: sentAt });

      const inferredThumbnail =
        metadata &&
        (metadata.thumbnailUrl ||
          metadata.thumbnailMimeType ||
          typeof metadata.thumbnailEncrypted === 'boolean' ||
          typeof metadata.thumbnailWidth === 'number' ||
          typeof metadata.thumbnailHeight === 'number');
      let hasThumbnailValue: 'Yes' | 'No' | 'Unknown' = 'Unknown';
      if (typeof metadata?.hasThumbnail === 'boolean') {
        hasThumbnailValue = metadata.hasThumbnail ? 'Yes' : 'No';
      } else if (inferredThumbnail) {
        hasThumbnailValue = 'Yes';
      } else if (metadata) {
        hasThumbnailValue = 'No';
      }
      rows.push({ key: 'hasThumbnail', label: 'Has Thumbnail', value: hasThumbnailValue });

      if (hasThumbnailValue === 'Yes') {
        if (metadata?.thumbnailMimeType) {
          rows.push({
            key: 'thumbnailMimeType',
            label: 'Thumbnail MIME Type',
            value: metadata.thumbnailMimeType,
          });
        }
        const thumbnailDimensions = formatDimensions(metadata?.thumbnailWidth, metadata?.thumbnailHeight);
        if (thumbnailDimensions) {
          rows.push({
            key: 'thumbnailDimensions',
            label: 'Thumbnail Dimensions',
            value: thumbnailDimensions,
          });
        }
        if (typeof metadata?.thumbnailEncrypted === 'boolean') {
          rows.push({
            key: 'thumbnailEncrypted',
            label: 'Thumbnail Encrypted',
            value: metadata.thumbnailEncrypted ? 'Yes' : 'No',
          });
        }
        if (metadata?.thumbnailUrl) {
          rows.push({
            key: 'thumbnailSource',
            label: 'Thumbnail Source',
            value: metadata.thumbnailUrl,
          });
        }
      }

      return rows;
    }, [metadataPanelVisible, alt, src, metadata]);

    const galleryVirtualizer = useVirtualizer({
      count: galleryVisible ? galleryList.length : 0,
      horizontal: true,
      getScrollElement: () => galleryScrollRef.current,
      estimateSize: () => GALLERY_ITEM_SIZE,
      overscan: 6,
    });
    const virtualItems = galleryVirtualizer.getVirtualItems();

    useEffect(
      () => () => {
        thumbnailObjectUrlsRef.current.forEach((objectUrl) => URL.revokeObjectURL(objectUrl));
        thumbnailObjectUrlsRef.current.clear();
      },
      []
    );

    useEffect(() => {
      const validIds = new Set(galleryList.map((item) => item.id));
      thumbnailLoadRef.current.forEach((_, key) => {
        if (!validIds.has(key)) thumbnailLoadRef.current.delete(key);
      });
      thumbnailObjectUrlsRef.current.forEach((objectUrl, key) => {
        if (validIds.has(key)) return;
        URL.revokeObjectURL(objectUrl);
        thumbnailObjectUrlsRef.current.delete(key);
      });
      setThumbnailStateMap((current) => {
        let changed = false;
        const next: Record<string, GalleryThumbnailState> = {};
        Object.entries(current).forEach(([key, value]) => {
          if (!validIds.has(key)) {
            changed = true;
            return;
          }
          next[key] = value;
        });
        return changed ? next : current;
      });
    }, [galleryList]);

    const ensureGalleryThumbnail = useCallback((item: ImageViewerGalleryItem) => {
      if (item.thumbnailSrc || !item.resolveThumbnail) return;
      if (thumbnailLoadRef.current.has(item.id)) return;
      const current = thumbnailStateRef.current[item.id];
      if (current?.status === 'ready' || current?.status === 'error') return;

      setThumbnailStateMap((state) => ({
        ...state,
        [item.id]: {
          status: 'loading',
        },
      }));

      const loadPromise = item
        .resolveThumbnail()
        .then((resolved) => {
          if (!resolved) {
            setThumbnailStateMap((state) => ({
              ...state,
              [item.id]: {
                status: 'error',
              },
            }));
            return;
          }

          if (resolved.ownedSrc) {
            const currentObjectUrl = thumbnailObjectUrlsRef.current.get(item.id);
            if (currentObjectUrl && currentObjectUrl !== resolved.src) {
              URL.revokeObjectURL(currentObjectUrl);
            }
            thumbnailObjectUrlsRef.current.set(item.id, resolved.src);
          }

          setThumbnailStateMap((state) => ({
            ...state,
            [item.id]: {
              status: 'ready',
              src: resolved.src,
              ownedSrc: resolved.ownedSrc,
            },
          }));
        })
        .catch(() => {
          setThumbnailStateMap((state) => ({
            ...state,
            [item.id]: {
              status: 'error',
            },
          }));
        })
        .finally(() => {
          thumbnailLoadRef.current.delete(item.id);
        });

      thumbnailLoadRef.current.set(item.id, loadPromise);
    }, []);

    useEffect(() => {
      if (!galleryVisible) return;
      virtualItems.forEach((virtualItem) => {
        const item = galleryList[virtualItem.index];
        if (item) ensureGalleryThumbnail(item);
      });
    }, [galleryVisible, virtualItems, galleryList, ensureGalleryThumbnail]);

    useEffect(() => {
      if (!galleryVisible || galleryCurrentIndex < 0) return;
      galleryVirtualizer.scrollToIndex(galleryCurrentIndex, {
        align: 'auto',
      });
    }, [galleryVisible, galleryCurrentIndex, galleryVirtualizer, galleryCurrentId]);

    const handleImageMouseDown: React.MouseEventHandler<HTMLImageElement> = (e) => {
      onMouseDown(e);
    };
    const handleImageDoubleClick: React.MouseEventHandler<HTMLImageElement> = () => {
      setZoom((z) => (z === 1 ? 2 : 1));
    };

    const handleWheel: React.WheelEventHandler = (e) => {
      e.preventDefault();
      e.stopPropagation();

      if (e.deltaY < 0) zoomIn();
      else if (e.deltaY > 0) zoomOut();
    };

    const handleDownload = async () => {
      const fileContent = await downloadMedia(src, mx.getAccessToken());
      FileSaver.saveAs(fileContent, alt);
    };

    const handleContentMouseMove: React.MouseEventHandler<HTMLDivElement> = (evt) => {
      const rect = evt.currentTarget.getBoundingClientRect();
      const zoneWidth = Math.max(rect.width * 0.16, 56);
      const offsetX = evt.clientX - rect.left;
      let nextEdge: 'left' | 'right' | null = null;
      if (offsetX <= zoneWidth) nextEdge = 'left';
      else if (offsetX >= rect.width - zoneWidth) nextEdge = 'right';
      setHoveredNavEdge((prev) => (prev === nextEdge ? prev : nextEdge));
    };

    const handleContentMouseLeave: React.MouseEventHandler<HTMLDivElement> = () => {
      setHoveredNavEdge(null);
    };

    const handlePrevClick = () => {
      setBusyNavEdge('left');
      onNavigatePrev?.();
    };

    const handleNextClick = () => {
      setBusyNavEdge('right');
      onNavigateNext?.();
    };

    const handleGalleryWheel: React.WheelEventHandler<HTMLDivElement> = (evt) => {
      const scroll = galleryScrollRef.current;
      if (!scroll) return;
      if (Math.abs(evt.deltaY) <= Math.abs(evt.deltaX)) return;
      evt.preventDefault();
      scroll.scrollLeft += evt.deltaY;
    };

    return (
      <Box
        className={classNames(css.ImageViewer, className)}
        direction="Column"
        {...props}
        ref={ref}
      >
        <Header className={css.ImageViewerHeader} size="400">
          <Box grow="Yes" alignItems="Center" gap="200">
            <IconButton size="300" radii="300" onClick={requestClose}>
              <Icon size="50" src={Icons.ArrowLeft} />
            </IconButton>
            <Text size="T300" truncate>
              {alt}
            </Text>
          </Box>
          <Box shrink="No" alignItems="Center" gap="200">
            <IconButton
              variant={zoom < 1 ? 'Success' : 'SurfaceVariant'}
              outlined={zoom < 1}
              size="300"
              radii="Pill"
              onClick={zoomOut}
              aria-label="Zoom Out"
            >
              <Icon size="50" src={Icons.Minus} />
            </IconButton>
            <Chip variant="SurfaceVariant" radii="Pill" onClick={() => setZoom(zoom === 1 ? 2 : 1)}>
              <Text size="B300">{Math.round(zoom * 100)}%</Text>
            </Chip>
            <IconButton
              variant={zoom > 1 ? 'Success' : 'SurfaceVariant'}
              outlined={zoom > 1}
              size="300"
              radii="Pill"
              onClick={zoomIn}
              aria-label="Zoom In"
            >
              <Icon size="50" src={Icons.Plus} />
            </IconButton>
            <Chip
              variant={showThumbnailGallery ? 'SurfaceVariant' : 'Secondary'}
              outlined={!showThumbnailGallery}
              radii="300"
              onClick={() => setShowThumbnailGallery((value) => !value)}
              before={<Icon size="50" src={showThumbnailGallery ? Icons.EyeBlind : Icons.Eye} />}
            >
              <Text size="B300">{showThumbnailGallery ? 'Hide Gallery' : 'Show Gallery'}</Text>
            </Chip>
            <Chip
              variant={showMetadataPanel ? 'SurfaceVariant' : 'Secondary'}
              outlined={!showMetadataPanel}
              radii="300"
              onClick={() => setShowMetadataPanel((value) => !value)}
              before={<Icon size="50" src={Icons.Info} />}
            >
              <Text size="B300">{showMetadataPanel ? 'Hide Metadata' : 'Show Metadata'}</Text>
            </Chip>
            <Chip
              variant="Primary"
              onClick={handleDownload}
              radii="300"
              before={<Icon size="50" src={Icons.Download} />}
            >
              <Text size="B300">Download</Text>
            </Chip>
          </Box>
        </Header>
        <Box
          grow="Yes"
          className={css.ImageViewerContent}
        >
          <Box
            className={css.ImageViewerMain}
            justifyContent="Center"
            alignItems="Center"
            onWheel={handleWheel}
            onMouseMove={handleContentMouseMove}
            onMouseLeave={handleContentMouseLeave}
          >
            {onNavigatePrev && (
              <button
                className={classNames(
                  css.ImageViewerNavArea,
                  css.ImageViewerNavAreaLeft,
                  !canNavigatePrev &&
                    !navigationBusy &&
                    hoveredNavEdge === 'left' &&
                    css.ImageViewerNavAreaDisabledHover,
                  canNavigatePrev &&
                    busyNavEdge === 'left' &&
                    (navigationBusy || hoveredNavEdge === 'left') &&
                    css.ImageViewerNavAreaBusyHold
                )}
                type="button"
                aria-label="Previous image"
                onClick={handlePrevClick}
                disabled={!canNavigatePrev || navigationBusy}
              >
                <Icon className={css.ImageViewerNavIcon} size="300" src={Icons.ChevronLeft} />
              </button>
            )}
            <img
              className={css.ImageViewerImg}
              style={{
                cursor,
                transform: `scale(${zoom}) translate(${pan.translateX}px, ${pan.translateY}px)`,
              }}
              src={src}
              alt={alt}
              draggable={false}
              onMouseDown={handleImageMouseDown}
              onDoubleClick={handleImageDoubleClick}
            />
            {onNavigateNext && (
              <button
                className={classNames(
                  css.ImageViewerNavArea,
                  css.ImageViewerNavAreaRight,
                  !canNavigateNext &&
                    !navigationBusy &&
                    hoveredNavEdge === 'right' &&
                    css.ImageViewerNavAreaDisabledHover,
                  canNavigateNext &&
                    busyNavEdge === 'right' &&
                    (navigationBusy || hoveredNavEdge === 'right') &&
                    css.ImageViewerNavAreaBusyHold
                )}
                type="button"
                aria-label="Next image"
                onClick={handleNextClick}
                disabled={!canNavigateNext || navigationBusy}
              >
                <Icon className={css.ImageViewerNavIcon} size="300" src={Icons.ChevronRight} />
              </button>
            )}
          </Box>
          {metadataPanelVisible && (
            <aside className={css.ImageViewerMetaPanel} aria-label="Image metadata">
              <div className={css.ImageViewerMetaPanelScroll}>
                <Box className={css.ImageViewerMetaPanelInner} direction="Column" gap="300">
                  <Text size="L400">Image Metadata</Text>
                  <div className={css.ImageViewerMetaList}>
                    {metadataRows.map((row) => (
                      <div key={row.key} className={css.ImageViewerMetaListItem}>
                        <Text className={css.ImageViewerMetaLabel} size="T200">
                          {row.label}
                        </Text>
                        <Text className={css.ImageViewerMetaValue} size="B300">
                          {row.value}
                        </Text>
                      </div>
                    ))}
                  </div>
                </Box>
              </div>
            </aside>
          )}
        </Box>
        {galleryVisible && (
          <Box className={css.ImageViewerGallery}>
            <div
              ref={galleryScrollRef}
              className={css.ImageViewerGalleryScroll}
              onWheel={handleGalleryWheel}
            >
              <div
                className={css.ImageViewerGalleryTrack}
                style={{
                  height: `${GALLERY_ITEM_HEIGHT}px`,
                  width: `${Math.max(galleryVirtualizer.getTotalSize(), GALLERY_ITEM_WIDTH)}px`,
                }}
              >
                {virtualItems.map((virtualItem) => {
                  const item = galleryList[virtualItem.index];
                  if (!item) return null;
                  const thumbnailState = thumbnailStateMap[item.id];
                  const thumbnailSrc = thumbnailState?.src ?? item.thumbnailSrc;
                  const active = item.id === galleryCurrentId;
                  return (
                    <button
                      key={item.id}
                      type="button"
                      className={classNames(
                        css.ImageViewerGalleryItem,
                        active && css.ImageViewerGalleryItemActive
                      )}
                      style={{
                        transform: `translateX(${virtualItem.start}px)`,
                        width: `${GALLERY_ITEM_WIDTH}px`,
                        height: `${GALLERY_ITEM_HEIGHT}px`,
                      }}
                      onClick={() => onGalleryItemSelect?.(item.id)}
                      aria-label={item.alt}
                      aria-current={active ? 'true' : undefined}
                      disabled={navigationBusy}
                    >
                      {thumbnailSrc ? (
                        <img
                          className={css.ImageViewerGalleryThumbImage}
                          src={thumbnailSrc}
                          alt={item.alt}
                          draggable={false}
                        />
                      ) : (
                        <div className={css.ImageViewerGalleryThumbFallback}>
                          {thumbnailState?.status === 'loading' ? (
                            <Spinner variant="Secondary" size="200" />
                          ) : (
                            <Text size="T200" truncate>
                              {item.alt}
                            </Text>
                          )}
                        </div>
                      )}
                    </button>
                  );
                })}
              </div>
            </div>
          </Box>
        )}
      </Box>
    );
  }
);
