import React, { Suspense } from 'react';
import type { EmojiBoardProps } from './EmojiBoard';
import { LazyPartBoundary, lazyPart } from '../lazy-part';

const EmojiBoardImpl = lazyPart<EmojiBoardProps>(() =>
  import('./EmojiBoard').then((module) => module.EmojiBoard)
);

/**
 * Lazy-loaded emoji & sticker picker board (with its own FocusTrap inside).
 * If it cannot be loaded, it closes and says so; the next open loads it again.
 */
export function EmojiBoard(props: EmojiBoardProps) {
  const { requestClose } = props;
  return (
    <LazyPartBoundary label="The emoji picker" onFailed={requestClose}>
      <Suspense fallback={null}>
        <EmojiBoardImpl {...props} />
      </Suspense>
    </LazyPartBoundary>
  );
}
