import React, { useEffect } from 'react';
import { useModalHistoryClose } from '../../src/app/hooks/useModalHistoryClose';

let mounts = 0;
/** How many times the stand-in viewer has mounted. */
export const viewerMounts = () => mounts;

/**
 * Loaded on first use by the lazy-frames harness, which can hold or fail its
 * request. Like the image viewer, it handles Back itself once it shows.
 */
export function LazyFrameViewer({ requestClose }: { requestClose: () => void }) {
  useModalHistoryClose('image-viewer', requestClose);
  useEffect(() => {
    mounts += 1;
  }, []);
  return <p>Viewer content</p>;
}
