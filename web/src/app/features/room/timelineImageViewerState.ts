import type { ImageViewerMetadata } from '../../components/image-viewer';

/** What the viewer shows of the picture it is on. */
export type ViewerTarget = {
  eventId: string;
  alt: string;
  /** The picture was in the gallery when it was opened. */
  inGallery: boolean;
  metadata?: ImageViewerMetadata;
};

export type ViewerState = ViewerTarget & {
  src?: string;
  ownedSrc: boolean;
  navigating: boolean;
  showLoadingIndicator: boolean;
  /** The picture could not be loaded, and none is on screen: it can be tried again. */
  failed: boolean;
};

/**
 * The viewer while a picture loads. A picture on screen stays there, with
 * its details, until the next one has loaded; a viewer with none on screen
 * shows the details of the one coming at once.
 */
export const beginShowing = (current: ViewerState | null, target: ViewerTarget): ViewerState =>
  current?.src
    ? { ...current, navigating: true, showLoadingIndicator: false, failed: false }
    : {
        ...target,
        src: undefined,
        ownedSrc: false,
        navigating: true,
        showLoadingIndicator: false,
        failed: false,
      };

/** The viewer once the picture has loaded: it replaces the one on screen. */
export const finishShowing = (
  target: ViewerTarget,
  resolved: { src: string; ownedSrc: boolean }
): ViewerState => ({
  ...target,
  src: resolved.src,
  ownedSrc: resolved.ownedSrc,
  navigating: false,
  showLoadingIndicator: false,
  failed: false,
});

/**
 * The viewer once the picture failed to load: the picture on screen stays,
 * and without one the failure shows, to be tried again.
 */
export const failShowing = (current: ViewerState): ViewerState => ({
  ...current,
  navigating: false,
  showLoadingIndicator: false,
  failed: !current.src,
});
