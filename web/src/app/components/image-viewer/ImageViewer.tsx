/* eslint-disable jsx-a11y/no-noninteractive-element-interactions */
import React, { useState } from 'react';
import FileSaver from 'file-saver';
import classNames from 'classnames';
import { Box, Chip, Header, Icon, IconButton, Icons, Text, as } from 'folds';
import * as css from './ImageViewer.css';
import { useZoom } from '../../hooks/useZoom';
import { usePan } from '../../hooks/usePan';
import { downloadMedia } from '../../utils/matrix';
import { useMatrixClient } from '../../hooks/useMatrixClient';

export type ImageViewerProps = {
  alt: string;
  src: string;
  requestClose: () => void;
  canNavigatePrev?: boolean;
  canNavigateNext?: boolean;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  navigationBusy?: boolean;
};

export const ImageViewer = as<'div', ImageViewerProps>(
  (
    {
      className,
      alt,
      src,
      requestClose,
      canNavigatePrev,
      canNavigateNext,
      onNavigatePrev,
      onNavigateNext,
      navigationBusy,
      ...props
    },
    ref
  ) => {
    const mx = useMatrixClient();
    const { zoom, zoomIn, zoomOut, setZoom } = useZoom(0.2);
    const { pan, cursor, onMouseDown } = usePan(zoom !== 1);
    const [hoveredNavEdge, setHoveredNavEdge] = useState<'left' | 'right' | null>(null);
    const [busyNavEdge, setBusyNavEdge] = useState<'left' | 'right' | null>(null);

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
      </Box>
    );
  }
);
