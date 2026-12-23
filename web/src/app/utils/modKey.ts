import { KeySymbol } from './key-symbol';

/**
 * Whether shortcuts take Command here, as `is-hotkey` reads `mod`: on a Mac,
 * and with a keyboard on an iPad.
 */
export const commandShortcuts = (): boolean =>
  typeof window !== 'undefined' && /Mac|iPod|iPhone|iPad/.test(window.navigator.platform);

/** What the key of the shortcuts is called on this device's keyboard. */
export const modKeyLabel = (): string => (commandShortcuts() ? KeySymbol.Command : 'Ctrl');
