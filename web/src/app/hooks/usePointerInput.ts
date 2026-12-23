import { useRef, useSyncExternalStore } from 'react';
import { onPointerInput, pointerInput, PointerInput } from '../utils/pointerInput';
import { mobileOrTablet } from '../utils/user-agent';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';

/** What the user points with now. Renders again when it changes. */
export const usePointerInput = (): PointerInput =>
  useSyncExternalStore(onPointerInput, pointerInput, () => 'mouse');

/**
 * Whether a menu opens as a sheet at the bottom instead of beside what it
 * belongs to: always in a phone's width, and on a phone or tablet when a
 * finger opened it. What opened it decides until it closes. `open` is the
 * menu's anchor, or whether it is open.
 */
export const useMenuInDrawer = (open: unknown): boolean => {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const opened = useRef<PointerInput>(undefined);
  if (!open) opened.current = undefined;
  else opened.current ??= pointerInput();
  return phone || (mobileOrTablet() && (opened.current ?? pointerInput()) === 'touch');
};
