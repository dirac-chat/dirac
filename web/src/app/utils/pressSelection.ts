/**
 * Which text the user selected, and which only their press for a menu did: on
 * a Mac, Safari and Chrome select the word under the pointer between the press
 * and the `contextmenu` event.
 */

type Ends = Pick<Selection, 'anchorNode' | 'anchorOffset' | 'focusNode' | 'focusOffset'>;

const selected = (): Ends | undefined => {
  const selection = window.getSelection();
  if (!selection || selection.isCollapsed) return undefined;
  const { anchorNode, anchorOffset, focusNode, focusOffset } = selection;
  return { anchorNode, anchorOffset, focusNode, focusOffset };
};

/** What was selected as the mouse or a pen was pressed for a menu, until anything else is pressed. */
let press: { before?: Ends } | undefined;

/** Whether text is selected, by the user and not by the press for the menu. */
export const userHasSelection = (): boolean => {
  const now = selected();
  if (!now || !press) return !!now;
  const { before } = press;
  return (
    !!before &&
    before.anchorNode === now.anchorNode &&
    before.anchorOffset === now.anchorOffset &&
    before.focusNode === now.focusNode &&
    before.focusOffset === now.focusOffset
  );
};

/** Takes away what only the press for a menu selected, as the app's own menu opens. */
export const dropPressSelection = (): void => {
  if (selected() && !userHasSelection()) window.getSelection()?.removeAllRanges();
};

// Followed from the page's start. With Control the main button is a Mac's right one.
if (typeof window !== 'undefined') {
  const options = { capture: true, passive: true };
  window.addEventListener(
    'pointerdown',
    ({ pointerType, button, ctrlKey }: PointerEvent) => {
      const forMenu = pointerType !== 'touch' && (button === 2 || (button === 0 && ctrlKey));
      press = forMenu ? { before: selected() } : undefined;
    },
    options
  );
  window.addEventListener(
    'keydown',
    () => {
      press = undefined;
    },
    options
  );
}
