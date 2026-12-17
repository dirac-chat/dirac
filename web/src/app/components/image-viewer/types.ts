import type { StartDownloadParams } from '../../hooks/useMediaDownload';

export type ImageViewerResolvedImage = {
  src: string;
  ownedSrc: boolean;
};

export type ImageViewerGalleryItem = {
  id: string;
  alt: string;
  thumbnailSrc?: string;
  /**
   * Loads the tile's picture. The signal aborts once the tile is scrolled
   * away; what it gives then is let go.
   */
  resolveThumbnail?: (signal?: AbortSignal) => Promise<ImageViewerResolvedImage | null>;
  // Locally hidden or Matrix-spoilered at viewer-open time. Such images stay
  // blurred (big image + thumbnail) until revealed within this viewer session.
  spoiler?: boolean;
};

export type ImageViewerMetadata = {
  sourceUrl?: string;
  filename?: string;
  // Deterministic per-upload id (encrypted hash or mxc) for the download-name suffix.
  downloadId?: string;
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
  thumbnailSizeBytes?: number;
  thumbnailEncrypted?: boolean;
};

export type ImageViewerProps = {
  alt: string;
  src?: string;
  requestClose: () => void;
  metadata?: ImageViewerMetadata;
  canNavigatePrev?: boolean;
  canNavigateNext?: boolean;
  onNavigatePrev?: () => void;
  onNavigateNext?: () => void;
  navigationBusy?: boolean;
  imageLoading?: boolean;
  // The picture could not be loaded; `onRetry` tries again.
  loadFailed?: boolean;
  onRetry?: () => void;
  galleryItems?: ImageViewerGalleryItem[];
  galleryCurrentId?: string;
  onGalleryItemSelect?: (itemId: string) => void;
  // Called when the viewer reveals a spoilered gallery item, so the host can
  // record the reveal wherever the timeline reads it from.
  onGalleryItemReveal?: (itemId: string) => void;
  // When the displayed image is a composite (e.g. an X/Twitter multi-photo
  // mosaic), these are the individual source images to actually download —
  // saving the composite itself is impossible (its host sends no CORS headers).
  // Each is downloaded separately. Falls back to `src` when absent.
  downloadUrls?: string[];
  // The attachment the picture shows, which Download saves instead of the
  // bytes on screen: those can be a thumbnail, or a JPEG made from a HEIC
  // picture for display.
  original?: StartDownloadParams;
};
