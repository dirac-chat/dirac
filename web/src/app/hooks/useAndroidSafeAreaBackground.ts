import { useEffect } from 'react';

import { isAndroid } from '../utils/user-agent';

const SAFE_AREA_BACKGROUND_PROPERTY = '--app-android-safe-area-background';

export const useAndroidSafeAreaBackground = (background: string) => {
  useEffect(() => {
    if (!isAndroid()) return undefined;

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
