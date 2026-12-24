import React, { useEffect, useRef } from 'react';
import type { EmojiBoardProps } from './EmojiBoard';
import { LazyPartBoundary, lazyPlace } from '../lazy-part';
import { useInDrawer } from '../drawer/Drawer';
import * as css from './components/styles.css';

/**
 * Holds the board's place while it loads: what it opens from places it by its
 * size, once. Closes on Escape, as the board does once it is there.
 */
function BoardLoading({ requestClose }: Pick<EmojiBoardProps, 'requestClose'>) {
  const close = useRef(requestClose);
  close.current = requestClose;
  useEffect(() => {
    const onKeyDown = (evt: KeyboardEvent) => {
      // An Escape that cancels an input method's composition belongs to it.
      if (evt.key !== 'Escape' || evt.isComposing || evt.keyCode === 229) return;
      evt.stopPropagation();
      close.current();
    };
    // On the window: before what the board was opened from (a dialog) hears it.
    window.addEventListener('keydown', onKeyDown, true);
    return () => window.removeEventListener('keydown', onKeyDown, true);
  }, []);
  return <div className={css.Base} aria-busy />;
}

function BoardWaiting({ requestClose, inline }: EmojiBoardProps) {
  // There the drawer takes the keys.
  const inDrawer = useInDrawer();
  return inline || inDrawer ? null : <BoardLoading requestClose={requestClose} />;
}

const EmojiBoardImpl = lazyPlace<EmojiBoardProps>(
  () => import('./EmojiBoard').then((module) => module.EmojiBoard),
  BoardWaiting
);

/**
 * Lazy-loaded emoji & sticker picker board (with its own FocusTrap inside).
 * If it cannot be loaded, it closes and says so; the next open loads it again.
 */
export function EmojiBoard(props: EmojiBoardProps) {
  const { requestClose } = props;
  return (
    <LazyPartBoundary label="The emoji picker" onFailed={requestClose}>
      <EmojiBoardImpl {...props} />
    </LazyPartBoundary>
  );
}
