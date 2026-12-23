import { useEffect } from 'react';

import { isAndroid } from '../utils/user-agent';

const SAFE_AREA_BACKGROUND_PROPERTY = '--app-android-safe-area-background';

/** Colors the strips under the system bars; `undefined` leaves them as they are. */
export const useAndroidSafeAreaBackground = (background: string | undefined) => {
  useEffect(() => {
    if (background === undefined || !isAndroid()) return undefined;

    const { style } = document.body;
    const previousBackground = style.getPropertyValue(SAFE_AREA_BACKGROUND_PROPERTY);
    style.setProperty(SAFE_AREA_BACKGROUND_PROPERTY, background);

    return () => {
      if (previousBackground) {
        style.setProperty(SAFE_AREA_BACKGROUND_PROPERTY, previousBackground);
        return;
      }

      style.removeProperty(SAFE_AREA_BACKGROUND_PROPERTY);
    };
  }, [background]);
};
