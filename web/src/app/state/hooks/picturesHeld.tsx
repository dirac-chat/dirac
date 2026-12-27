import React, {
  ReactNode,
  createContext,
  useCallback,
  useContext,
  useSyncExternalStore,
} from 'react';
import { appPicturesLoad } from '../pictureLoading';
import { settings, useSetting } from '../preferences';

/*
 * The one place that says whether a picture may load where the user wants
 * none by itself. What loads pictures asks here (`useAvatarMedia`,
 * `useCachedMediaSrc`, `useBanner`, `usePictureHue`, `notificationPicture`),
 * so that a view which shows one through them needs nothing of its own;
 * `web/tests/support/pictureGuards.mjs` refuses any other way to load one.
 */

const AskedContext = createContext(false);

/**
 * Around a place that was opened to see, choose or change pictures: they load
 * there whatever the setting says.
 */
export function PicturesAsked({
  asked = true,
  children,
}: {
  asked?: boolean;
  children: ReactNode;
}) {
  const already = useContext(AskedContext);
  return <AskedContext.Provider value={already || asked}>{children}</AskedContext.Provider>;
}

/** Whether pictures of people, rooms and roles, banners and custom emoji wait for a press here. */
export const usePicturesHeld = (): boolean => {
  const [loading] = useSetting('mediaAutoLoad');
  const asked = useContext(AskedContext);
  return !asked && !appPicturesLoad(loading);
};

/** The same outside of any view. */
export const picturesHeldNow = (): boolean => !appPicturesLoad(settings.get('mediaAutoLoad'));

// The emoji and stickers pressed since the app started: each shows everywhere
// from then on.
const pressed = new Set<string>();
const listeners = new Set<() => void>();
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** Shows the emoji or sticker at `mxc` everywhere until the app is closed. */
export const askForPicture = (mxc: string): void => {
  if (pressed.has(mxc)) return;
  pressed.add(mxc);
  listeners.forEach((listener) => listener());
};

/** Whether the emoji or sticker at `mxc` waits for a press here. Never for ordinary emoji. */
export const usePictureHeld = (mxc: string | undefined): boolean => {
  const held = usePicturesHeld();
  const asked = useSyncExternalStore(
    subscribe,
    useCallback(() => mxc !== undefined && pressed.has(mxc), [mxc])
  );
  return held && !asked && !!mxc?.startsWith('mxc://');
};
