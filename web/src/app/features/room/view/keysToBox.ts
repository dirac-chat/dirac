type Press = Pick<
  KeyboardEvent,
  'key' | 'shiftKey' | 'ctrlKey' | 'altKey' | 'metaKey' | 'isComposing' | 'keyCode'
>;

/** What scrolls, moves the focus, presses what has it, or does nothing by itself. */
const NOT_FOR_THE_BOX = new Set([
  'Shift',
  'Control',
  'Alt',
  'AltGraph',
  'Meta',
  'OS',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'PageUp',
  'PageDown',
  'Home',
  'End',
  'Tab',
  ' ',
  'Enter',
  'ContextMenu',
  'NumLock',
  'ScrollLock',
]);

/** Whether a key that nothing with the focus takes belongs in the message box. */
export const goesToBox = ({ key, ctrlKey, altKey, metaKey }: Press): boolean =>
  !ctrlKey && !altKey && !metaKey && !NOT_FOR_THE_BOX.has(key) && !/^F\d{1,2}$/.test(key);

export const isPasteKey = ({ key, shiftKey, ctrlKey, altKey, metaKey }: Press): boolean =>
  ctrlKey !== metaKey && !shiftKey && !altKey && key.toLowerCase() === 'v';

/**
 * The letter that a key writes. None for a key that writes nothing, and for one
 * that a keyboard is still making a letter of: the browser alone knows that.
 */
export const letterOf = ({ key, isComposing, keyCode }: Press): string | undefined =>
  !isComposing && keyCode !== 229 && Array.from(key).length === 1 ? key : undefined;
