import { RefObject, useEffect, useLayoutEffect, useRef } from 'react';

type Row = { item: { id: string } };

/**
 * Keeps the focus in the timeline when what had it leaves the page: the row
 * of a deleted message, or one the user scrolled far away from. It goes to
 * the row that took its place, or, far from there, to the first one in view
 * (`firstId`), so that the keys that scroll and Tab go on from what is seen.
 * Not from an editor: whoever closes that says where the focus goes.
 */
export const useFocusStays = (
  contentRef: RefObject<HTMLElement | null>,
  rows: ReadonlyArray<Row>,
  firstId: () => string | undefined
) => {
  const focusedRef = useRef<{ element: HTMLElement; id: string }>(undefined);
  const beforeRef = useRef(rows);
  const firstIdRef = useRef(firstId);
  firstIdRef.current = firstId;

  useEffect(() => {
    const content = contentRef.current;
    if (!content) return undefined;
    const onFocusIn = ({ target }: FocusEvent) => {
      const element = target as HTMLElement;
      const id = element.closest<HTMLElement>('[data-item-id]')?.dataset.itemId;
      focusedRef.current = id && !element.isContentEditable ? { element, id } : undefined;
    };
    const onFocusOut = () => {
      // Taken out of the page or left by the user, which is known only after.
      queueMicrotask(() => {
        const { element } = focusedRef.current ?? {};
        if (element?.isConnected && document.activeElement !== element) {
          focusedRef.current = undefined;
        }
      });
    };
    content.addEventListener('focusin', onFocusIn);
    content.addEventListener('focusout', onFocusOut);
    return () => {
      content.removeEventListener('focusin', onFocusIn);
      content.removeEventListener('focusout', onFocusOut);
    };
  }, [contentRef]);

  useLayoutEffect(() => {
    const before = beforeRef.current;
    beforeRef.current = rows;
    const content = contentRef.current;
    const lost = focusedRef.current;
    if (!content || !lost || lost.element.isConnected) return;
    focusedRef.current = undefined;
    if (document.activeElement !== document.body) return;
    const elementOf = (id: string) =>
      content.querySelector<HTMLElement>(`[data-item-id="${CSS.escape(id)}"]`);
    const inView = (element: HTMLElement) => {
      const { top, bottom } = element.getBoundingClientRect();
      const view = content.parentElement?.getBoundingClientRect();
      return !!view && bottom > view.top && top < view.bottom;
    };
    const at = before.findIndex(({ item }) => item.id === lost.id);
    const near = [...before.slice(at), ...before.slice(0, Math.max(0, at)).reverse()]
      .map(({ item }) => elementOf(item.id))
      .find((element) => element !== null);
    const first = firstIdRef.current();
    const next = near && inView(near) ? near : first && elementOf(first);
    if (next) next.focus({ preventScroll: true });
  }, [contentRef, rows]);
};
