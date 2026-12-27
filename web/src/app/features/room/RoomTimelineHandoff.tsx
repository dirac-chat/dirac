import React, { DragEventHandler, ReactNode, useCallback, useLayoutEffect, useRef } from 'react';
import { Box, config } from 'folds';
import { DefaultPlaceholder, MessageBase } from '../../components/message';
import * as css from './RoomTimeline.css';

const HOLD_MS = 150;

// The room page listens for file drops outside the editor too. Intercept
// drags before they can reach that listener while the outgoing room is shown.
const blockDrag: DragEventHandler<HTMLDivElement> = (event) => {
  event.preventDefault();
  event.stopPropagation();
};

/** Same palette and spacing as the timeline while the room's details arrive. */
export function RoomTimelinePlaceholder() {
  return (
    <Box
      aria-hidden
      data-timeline-loading
      grow="Yes"
      direction="Column"
      justifyContent="End"
      style={{ padding: `${config.space.S600} 0` }}
    >
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
      <MessageBase>
        <DefaultPlaceholder />
      </MessageBase>
    </Box>
  );
}

type HandoffProps = {
  /**
   * Whether the successor takes over by itself, in the same place: the copy
   * stays until it has its messages. Where the user went somewhere else, what
   * is still loading there shows after a moment.
   */
  stays: boolean;
  children: (hold: (scroll: HTMLElement) => void, ready: () => void) => ReactNode;
};

/** A short-lived, inert copy of the outgoing viewport while its successor opens. */
export function RoomTimelineHandoff({ stays, children }: HandoffProps) {
  const overlayRef = useRef<HTMLDivElement>(null);
  const timeoutRef = useRef<number>(undefined);
  const staysRef = useRef(stays);
  staysRef.current = stays;
  const pendingRef = useRef<{ scroll: HTMLElement; top: number }>(undefined);

  const clear = useCallback(() => {
    pendingRef.current = undefined;
    window.clearTimeout(timeoutRef.current);
    overlayRef.current?.replaceChildren();
  }, []);
  useLayoutEffect(() => clear, [clear]);
  // One left while the copy still stood for its messages.
  useLayoutEffect(() => {
    if (stays || !overlayRef.current?.childElementCount) return;
    window.clearTimeout(timeoutRef.current);
    timeoutRef.current = window.setTimeout(clear, HOLD_MS);
  }, [stays, clear]);

  const hold = useCallback(
    (scroll: HTMLElement) => {
      if (!scroll.clientHeight) return;
      const pending = { scroll, top: scroll.scrollTop };
      pendingRef.current = pending;
      // The next timeline's layout effect can position a cached snapshot
      // in this commit. In that case clear() cancels the copy entirely.
      queueMicrotask(() => {
        const overlay = overlayRef.current;
        if (!overlay || pendingRef.current !== pending) return;
        clear();
        const copy = scroll.cloneNode(true) as HTMLElement;
        // The copy has no live React tree or actions. Avoid loading players
        // again and keep duplicate DOM IDs out of the document.
        copy.removeAttribute('data-testid');
        copy.inert = true;
        copy.style.overflow = 'hidden';
        copy
          .querySelectorAll('iframe, audio, video, [contenteditable]')
          .forEach((el) => el.remove());
        copy.querySelectorAll('[id]').forEach((el) => el.removeAttribute('id'));
        copy.querySelectorAll('[data-item-id], [data-message-id], [data-testid]').forEach((el) => {
          el.removeAttribute('data-item-id');
          el.removeAttribute('data-message-id');
          el.removeAttribute('data-testid');
        });
        overlay.append(copy);
        copy.scrollTop = pending.top;
        if (!staysRef.current) timeoutRef.current = window.setTimeout(clear, HOLD_MS);
      });
    },
    [clear]
  );

  return (
    <Box grow="Yes" direction="Column" style={{ position: 'relative', minHeight: 0 }}>
      {children(hold, clear)}
      <div
        ref={overlayRef}
        className={css.TimelineHandoff}
        aria-hidden
        data-testid="timeline-handoff"
        onDragStartCapture={blockDrag}
        onDragEnterCapture={blockDrag}
        onDragOverCapture={blockDrag}
        onDropCapture={blockDrag}
        onPasteCapture={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      />
    </Box>
  );
}
