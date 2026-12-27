import { settings } from '../../state/preferences';
import type { Settings } from '../../state/preferences/store';

/**
 * Whether one's own background is blurred now. On a device that does not know
 * yet what the account has it is, so that nobody sees a room its owner keeps
 * blurred elsewhere.
 */
export const blursNow = (from: Settings = settings): boolean =>
  from.get('callBlur') || from.isUnheard('callBlur');
