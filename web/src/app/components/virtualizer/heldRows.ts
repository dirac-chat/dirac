import { RefObject } from 'react';
import { Range, defaultRangeExtractor } from '@tanstack/react-virtual';

/**
 * The rows a virtualizer mounts: those in view and, wherever they are, the
 * one with the focus and the one with an open menu (`data-hover`). A room
 * that moves far up because someone wrote in it, or that is scrolled away,
 * would otherwise take its menu and the focus with it.
 */
export const withHeldRows =
  (listRef: RefObject<HTMLElement | null>, keyAt: (index: number) => string) =>
  (range: Range): number[] => {
    const shown = defaultRangeExtractor(range);
    const held = new Set(
      Array.from(
        listRef.current?.querySelectorAll(':focus, [data-hover="true"]') ?? [],
        (element) => element.closest<HTMLElement>('[data-key]')?.dataset.key
      )
    );
    if (held.size === 0) return shown;
    const first = shown[0] ?? 0;
    const last = shown[shown.length - 1] ?? -1;
    const before: number[] = [];
    const after: number[] = [];
    for (let index = 0; index < range.count; index += 1) {
      if (index < first && held.has(keyAt(index))) before.push(index);
      if (index > last && held.has(keyAt(index))) after.push(index);
    }
    return [...before, ...shown, ...after];
  };
