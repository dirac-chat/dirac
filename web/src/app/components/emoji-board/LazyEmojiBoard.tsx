import React, { Suspense, lazy } from 'react';
import type { EmojiBoardProps } from './EmojiBoard';

const EmojiBoardImpl = lazy(() =>
  import('./EmojiBoard').then((module) => ({ default: module.EmojiBoard }))
);

/** Lazy-loaded emoji & sticker picker board (with its own FocusTrap inside). */
export function EmojiBoard(props: EmojiBoardProps) {
  return (
    <Suspense fallback={null}>
      <EmojiBoardImpl {...props} />
    </Suspense>
  );
}
