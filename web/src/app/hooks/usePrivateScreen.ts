import { useEffect } from 'react';

/** The Android app's listener (MainActivity), on the app's own pages only. */
type AndroidPrivateScreen = { postMessage: (message: 'on' | 'off') => void };

/**
 * While `active`, what is on screen is for the user alone: the Android app
 * keeps it out of the picture the list of recent apps shows of it. A
 * screenshot the user takes works as ever.
 */
export const usePrivateScreen = (active: boolean): void => {
  useEffect(() => {
    const android = (window as { diracPrivateScreen?: AndroidPrivateScreen }).diracPrivateScreen;
    if (!active || !android) return undefined;
    android.postMessage('on');
    return () => android.postMessage('off');
  }, [active]);
};
