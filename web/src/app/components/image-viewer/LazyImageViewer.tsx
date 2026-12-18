import React, { ComponentProps } from 'react';
import { as } from 'folds';
import type { ImageViewerProps } from './types';
import type { ImageViewer as ImageViewerComponent } from './ImageViewer';
import { LazyPartBoundary, lazyPart } from '../lazy-part';

const ImageViewerImpl = lazyPart<ComponentProps<typeof ImageViewerComponent>>(() =>
  import('./ImageViewer').then((module) => module.ImageViewer)
);

/**
 * Lazy-loaded lightbox image viewer, rendered inside `AttachmentViewerOverlay`,
 * whose `Suspense` shows the frame's own way out while the code loads. If its
 * code cannot be loaded, the viewer closes and says so; the next picture
 * opened loads it again.
 */
export const ImageViewer = as<'div', ImageViewerProps>((props, ref) => (
  <LazyPartBoundary label="The image viewer" onFailed={props.requestClose}>
    <ImageViewerImpl {...props} ref={ref} />
  </LazyPartBoundary>
));
