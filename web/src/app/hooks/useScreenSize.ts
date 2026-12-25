import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useElementSizeObserver } from './useElementSizeObserver';
import { mobileOrTablet } from '../utils/user-agent';

export const TABLET_BREAKPOINT = 1124;
export const MOBILE_BREAKPOINT = 750;

export enum ScreenSize {
  Desktop = 'Desktop',
  Tablet = 'Tablet',
  Mobile = 'Mobile',
}

export const getScreenSize = (width: number): ScreenSize => {
  if (width > TABLET_BREAKPOINT) return ScreenSize.Desktop;
  if (width > MOBILE_BREAKPOINT) return ScreenSize.Tablet;
  return ScreenSize.Mobile;
};

export const useScreenSize = (): ScreenSize => {
  const [size, setSize] = useState<ScreenSize>(getScreenSize(document.body.clientWidth));

  useElementSizeObserver(
    useCallback(() => document.body, []),
    useCallback((width) => setSize(getScreenSize(width)), [])
  );

  // The observer tells of a new size only once the page is laid out for the
  // last one: for a frame the messages would be squeezed beside columns that
  // are about to go, and the reading place lost.
  useEffect(() => {
    const onResize = () => setSize(getScreenSize(document.body.clientWidth));
    window.addEventListener('resize', onResize);
    return () => window.removeEventListener('resize', onResize);
  }, []);

  return size;
};

/** Below this short side (CSS px) a touch screen is a phone's. */
export const PHONE_SHORT_SIDE = 600;
/** Below this long side (CSS px) a touch screen is a phone's, open or not. */
export const PHONE_LONG_SIDE = 920;

/**
 * Whether this is a phone's touch screen, as a phone and a tablet differ
 * for what fits on the screen: a phone in either direction, and a foldable
 * folded or open, since opening it adds width but not height. Tablets and
 * computers are not, touch or not.
 *
 * Read from the screen, not the window: the on-screen keyboard, which
 * shortens the window on Android, a split window and turning the device
 * change nothing. The sides, in CSS px: phones are 360 to 432 across;
 * open foldables are near square with a long side of about 840 to 890
 * (the emulator's 7.6" fold-in is 674 x 841); tablets have a long side
 * from about 960 (8 inches) up (Pixel Tablet 800 x 1280).
 */
export const isPhoneTouchScreen = (): boolean => {
  if (!mobileOrTablet()) return false;
  const { width, height } = window.screen;
  return Math.min(width, height) < PHONE_SHORT_SIDE || Math.max(width, height) < PHONE_LONG_SIDE;
};

const ScreenSizeContext = createContext<ScreenSize | null>(null);
export const ScreenSizeProvider = ScreenSizeContext.Provider;

export const useScreenSizeContext = (): ScreenSize => {
  const screenSize = useContext(ScreenSizeContext);
  if (screenSize === null) {
    throw new Error('Screen size not provided!');
  }
  return screenSize;
};
