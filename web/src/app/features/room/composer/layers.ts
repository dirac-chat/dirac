import { DIALOG_FRAME_ATTRIBUTE } from '../../../utils/dialogFocus';

/** Whether a key was pressed in something that lies over the page, as a dialog or a menu does. */
export const isInLayer = (target: EventTarget | null): boolean =>
  target instanceof Element &&
  target.closest(`[${DIALOG_FRAME_ATTRIBUTE}], #portalContainer`) !== null;
