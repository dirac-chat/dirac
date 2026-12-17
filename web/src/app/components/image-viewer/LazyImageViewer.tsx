import React, { lazy } from 'react';
import { as } from 'folds';
import type { ImageViewerProps } from './types';

const ImageViewerImpl = lazy(() =>
  import('./ImageViewer').then((module) => ({ default: module.ImageViewer }))
);

/**
 * Lazy-loaded lightbox image viewer. Rendered inside `AttachmentViewerOverlay`,
 * which owns the `<Suspense fallback={null}>` boundary above its `<FocusTrap>`.
 */
export const ImageViewer = as<'div', ImageViewerProps>((props, ref) => (
  <ImageViewerImpl {...props} ref={ref} />
));
