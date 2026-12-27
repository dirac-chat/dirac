export const timelineJump = (target: string | undefined) => {
  let pending = target;
  return {
    target: () => pending,
    cancel: () => {
      pending = undefined;
    },
  };
};

/** The keys that scroll what has the focus. */
export const scrollKeys = new Set([
  'ArrowUp',
  'ArrowDown',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  ' ',
]);

export const watchTimelineScrollInput = (
  scroll: HTMLElement,
  onScrollInput: (event: Event) => void
) => {
  const onKey = (event: KeyboardEvent) => {
    if (!event.defaultPrevented && scrollKeys.has(event.key)) onScrollInput(event);
  };
  const onPointer = (event: PointerEvent) => {
    if (event.button === 1 || (event.button === 0 && event.target === scroll)) onScrollInput(event);
  };

  scroll.addEventListener('wheel', onScrollInput, { passive: true });
  scroll.addEventListener('touchmove', onScrollInput, { passive: true });
  scroll.addEventListener('keydown', onKey);
  scroll.addEventListener('pointerdown', onPointer);
  return () => {
    scroll.removeEventListener('wheel', onScrollInput);
    scroll.removeEventListener('touchmove', onScrollInput);
    scroll.removeEventListener('keydown', onKey);
    scroll.removeEventListener('pointerdown', onPointer);
  };
};
