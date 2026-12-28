import React from 'react';
import classNames from 'classnames';
import { Box, Chip, Header, Icon, IconButton, Icons, Text } from 'folds';
import * as frame from './viewerFrame.css';

export type ViewerBarProps = {
  alt: string;
  /** On a phone or for a finger: icons alone, and larger. */
  compact: boolean;
  requestClose: () => void;
  zoom: number;
  onZoomIn: () => void;
  onZoomOut: () => void;
  onZoomToggle: () => void;
  galleryShown: boolean;
  onGalleryToggle: () => void;
  infoShown: boolean;
  onInfoToggle: () => void;
  canDownload: boolean;
  onDownload: () => void;
};

/** What stands above a picture: its name, and the buttons for it. */
export function ViewerBar({
  alt,
  compact,
  requestClose,
  zoom,
  onZoomIn,
  onZoomOut,
  onZoomToggle,
  galleryShown,
  onGalleryToggle,
  infoShown,
  onInfoToggle,
  canDownload,
  onDownload,
}: ViewerBarProps) {
  return (
    <Header
      className={classNames(frame.ImageViewerHeader, compact && frame.ImageViewerHeaderCompact)}
      size={compact ? '600' : '400'}
    >
      {compact ? (
        <>
          {/* The sides share the room beside the zoom controls but never
              take less than their own buttons: at phone width the right
              side's three would otherwise slide over the zoom controls. */}
          <Box
            grow="Yes"
            basis="No"
            alignItems="Center"
            gap="200"
            style={{ minWidth: 'max-content' }}
          >
            <IconButton
              size="400"
              radii="300"
              onClick={requestClose}
              aria-label="Close image viewer"
            >
              {/* size 400 matches the room timeline header's mobile back
                  arrow (same glyph, same scale) so the two read as one. */}
              <Icon size="400" src={Icons.ArrowLeft} />
            </IconButton>
          </Box>
          <Box shrink="No" alignItems="Center" gap="200" className={frame.ImageViewerZoomControls}>
            <IconButton
              variant={zoom < 1 ? 'Success' : 'SurfaceVariant'}
              outlined={zoom < 1}
              size="400"
              radii="Pill"
              onClick={onZoomOut}
              aria-label="Zoom Out"
            >
              <Icon size="100" src={Icons.Minus} />
            </IconButton>
            <IconButton
              variant="SurfaceVariant"
              size="400"
              radii="Pill"
              onClick={onZoomToggle}
              aria-label={`Toggle zoom, currently ${Math.round(zoom * 100)}%`}
              title={`${Math.round(zoom * 100)}%`}
            >
              <Icon size="100" src={Icons.Search} />
            </IconButton>
            <IconButton
              variant={zoom > 1 ? 'Success' : 'SurfaceVariant'}
              outlined={zoom > 1}
              size="400"
              radii="Pill"
              onClick={onZoomIn}
              aria-label="Zoom In"
            >
              <Icon size="100" src={Icons.Plus} />
            </IconButton>
          </Box>
          <Box
            grow="Yes"
            basis="No"
            alignItems="Center"
            justifyContent="End"
            gap="200"
            style={{ minWidth: 'max-content' }}
          >
            <IconButton
              variant={galleryShown ? 'Secondary' : 'SurfaceVariant'}
              outlined={galleryShown}
              size="400"
              radii="300"
              onClick={onGalleryToggle}
              aria-label={galleryShown ? 'Hide gallery' : 'Show gallery'}
              title={galleryShown ? 'Hide gallery' : 'Show gallery'}
            >
              <Icon size="100" src={galleryShown ? Icons.EyeBlind : Icons.Photo} />
            </IconButton>
            <IconButton
              variant={infoShown ? 'Secondary' : 'SurfaceVariant'}
              outlined={infoShown}
              size="400"
              radii="300"
              onClick={onInfoToggle}
              aria-label={infoShown ? 'Hide metadata' : 'Show metadata'}
              title={infoShown ? 'Hide metadata' : 'Show metadata'}
            >
              <Icon size="100" src={Icons.Info} />
            </IconButton>
            <IconButton
              variant="Primary"
              size="400"
              radii="300"
              onClick={onDownload}
              aria-label="Download image"
              aria-disabled={!canDownload}
              disabled={!canDownload}
            >
              <Icon size="100" src={Icons.Download} />
            </IconButton>
          </Box>
        </>
      ) : (
        <>
          <Box grow="Yes" alignItems="Center" gap="200">
            <IconButton
              size="300"
              radii="300"
              onClick={requestClose}
              aria-label="Close image viewer"
            >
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
              onClick={onZoomOut}
              aria-label="Zoom Out"
            >
              <Icon size="50" src={Icons.Minus} />
            </IconButton>
            <Chip variant="SurfaceVariant" radii="Pill" onClick={onZoomToggle}>
              <Text size="B300">{Math.round(zoom * 100)}%</Text>
            </Chip>
            <IconButton
              variant={zoom > 1 ? 'Success' : 'SurfaceVariant'}
              outlined={zoom > 1}
              size="300"
              radii="Pill"
              onClick={onZoomIn}
              aria-label="Zoom In"
            >
              <Icon size="50" src={Icons.Plus} />
            </IconButton>
            <Chip
              variant={galleryShown ? 'Secondary' : 'SurfaceVariant'}
              outlined={galleryShown}
              radii="300"
              onClick={onGalleryToggle}
              before={<Icon size="50" src={galleryShown ? Icons.EyeBlind : Icons.Eye} />}
            >
              <Text size="B300">{galleryShown ? 'Hide Gallery' : 'Show Gallery'}</Text>
            </Chip>
            <Chip
              variant={infoShown ? 'Secondary' : 'SurfaceVariant'}
              outlined={infoShown}
              radii="300"
              onClick={onInfoToggle}
              before={<Icon size="50" src={Icons.Info} />}
            >
              <Text size="B300">{infoShown ? 'Hide Metadata' : 'Show Metadata'}</Text>
            </Chip>
            <Chip
              variant="Primary"
              onClick={onDownload}
              radii="300"
              before={<Icon size="50" src={Icons.Download} />}
              aria-disabled={!canDownload}
            >
              <Text size="B300">Download</Text>
            </Chip>
          </Box>
        </>
      )}
    </Header>
  );
}
