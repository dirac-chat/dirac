import { useEffect } from 'react';

import { isAndroid } from '../utils/user-agent';

const SAFE_AREA_BACKGROUND_PROPERTY = '--app-android-safe-area-background';

/** What is shown now and wants a color of its own, the latest last. */
let wanted: { background: string }[] = [];

const apply = () => {
  const { style } = document.body;
  const latest = wanted[wanted.length - 1];
  if (latest) style.setProperty(SAFE_AREA_BACKGROUND_PROPERTY, latest.background);
  else style.removeProperty(SAFE_AREA_BACKGROUND_PROPERTY);
};

/**
 * Colors the strips under Android's system bars; `undefined` leaves them as
 * they are. The latest color wins; when it goes, that of what is still shown
 * is back, in whatever order they go.
 */
export const useAndroidSafeAreaBackground = (background: string | undefined) => {
  useEffect(() => {
    if (background === undefined || !isAndroid()) return undefined;

    const mine = { background };
    wanted.push(mine);
    apply();

    return () => {
      wanted = wanted.filter((one) => one !== mine);
      apply();
    };
  }, [background]);
};
