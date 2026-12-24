/**
 * Now and then Firefox sends the `contextmenu` event of a right click to what
 * surrounds the element under the pointer, seen just after a room has opened:
 * the press itself went to the message, the event to the list around it, and
 * no menu came. Such an event is passed on to what is under the pointer.
 */
export const openMenusUnderPointer = (doc: Document = document): (() => void) => {
  const onContextMenu = (event: MouseEvent) => {
    // A key opens the menu of what has the focus, wherever the pointer is.
    const byPointer =
      event.button === 2 || (event instanceof PointerEvent && event.pointerType === 'mouse');
    if (!byPointer || !(event.target instanceof Element)) return;
    const under = doc.elementFromPoint(event.clientX, event.clientY);
    if (!under || under === event.target || !event.target.contains(under)) return;
    event.stopImmediatePropagation();
    // The event serves as the description of its copy.
    const copy =
      event instanceof PointerEvent
        ? new PointerEvent('contextmenu', event)
        : new MouseEvent('contextmenu', event);
    if (!under.dispatchEvent(copy)) event.preventDefault();
  };
  doc.addEventListener('contextmenu', onContextMenu, true);
  return () => doc.removeEventListener('contextmenu', onContextMenu, true);
};
