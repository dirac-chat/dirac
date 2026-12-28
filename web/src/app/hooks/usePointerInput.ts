import { useSyncExternalStore } from 'react';
import { onPointerInput, pointerInput, PointerInput } from '../utils/pointerInput';
import { mobileOrTablet } from '../utils/user-agent';
import { useFrameAsOpened } from './useFrameAsOpened';
import { ScreenSize, useScreenSizeContext } from './useScreenSize';

/** What the user points with now. Renders again when it changes. */
export const usePointerInput = (): PointerInput =>
  useSyncExternalStore(onPointerInput, pointerInput, () => 'mouse');

/**
 * Whether a menu opens as a sheet at the bottom instead of beside what it
 * belongs to: always in a phone's width, and on a phone or tablet when a
 * finger opened it. What opened it decides until it closes, and a sheet stays
 * one in a window that gets wide; a menu beside something has lost its place
 * in one that gets narrow. `open` is the menu's anchor, or whether it is open.
 */
export const useMenuInDrawer = (open: unknown): boolean => {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const sheet = useFrameAsOpened(phone || (mobileOrTablet() && pointerInput() === 'touch'), !!open);
  return phone || sheet;
};
