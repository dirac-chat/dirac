import React from 'react';
import { Box, Icon, Icons, Text, color, config, toRem } from 'folds';
import { useFilePreview } from '../../hooks/useFilePreview';
import { getFileTypeIcon } from '../../utils/common';
import { kindFromType } from '../../utils/media/filePreview';

type FilePreviewTileProps = {
  file: File;
  /** The side of the square, in pixels. */
  size?: number;
  /** The test ID of the square. */
  testId?: string;
};

/**
 * One file of a share as a square: its picture, a still of its video, a
 * quiet placeholder while either is being made, or else its icon and name.
 * Never the webview's broken-image mark.
 */
export function FilePreviewTile({
  file,
  size = 72,
  testId = 'share-preview-tile',
}: FilePreviewTileProps) {
  const { preview, onError } = useFilePreview(file);
  const video = kindFromType(file.type) === 'video';
  const frame: React.CSSProperties = {
    position: 'relative',
    flexShrink: 0,
    width: toRem(size),
    height: toRem(size),
    borderRadius: config.radii.R300,
    overflow: 'hidden',
    backgroundColor: color.SurfaceVariant.Container,
    color: color.SurfaceVariant.OnContainer,
  };

  if (preview.state === 'image') {
    return (
      <div style={frame} data-testid={testId} data-preview="image">
        <img
          src={preview.url}
          alt={file.name}
          onError={onError}
          decoding="async"
          style={{ width: '100%', height: '100%', objectFit: 'cover', display: 'block' }}
        />
        {video && (
          <Box
            alignItems="Center"
            justifyContent="Center"
            style={{
              position: 'absolute',
              inset: 0,
              color: 'white',
              filter: 'drop-shadow(0 0 3px rgba(0, 0, 0, 0.6))',
            }}
          >
            <Icon size="300" src={Icons.Play} filled />
          </Box>
        )}
      </div>
    );
  }

  if (preview.state === 'loading') {
    return (
      <Box
        role="img"
        aria-label={file.name}
        aria-busy
        alignItems="Center"
        justifyContent="Center"
        style={frame}
        data-testid={testId}
        data-preview="loading"
      >
        <Icon size="200" src={getFileTypeIcon(Icons, file.type)} style={{ opacity: 0.35 }} />
      </Box>
    );
  }

  return (
    <Box
      role="img"
      aria-label={file.name}
      direction="Column"
      alignItems="Center"
      justifyContent="Center"
      gap="100"
      style={{ ...frame, padding: config.space.S100 }}
      data-testid={testId}
      data-preview="file"
    >
      <Icon size="200" src={getFileTypeIcon(Icons, video ? 'video' : file.type)} />
      <Text
        size="T200"
        align="Center"
        aria-hidden
        style={{
          maxWidth: '100%',
          overflow: 'hidden',
          display: '-webkit-box',
          WebkitLineClamp: 2,
          WebkitBoxOrient: 'vertical',
          wordBreak: 'break-all',
          lineHeight: 1.2,
        }}
      >
        {file.name}
      </Text>
    </Box>
  );
}
