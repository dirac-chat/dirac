import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';

/**
 * Whether the mobile navigation panel is visually revealed.
 * This is purely visual state — it does NOT change the URL or deselect any channel.
 * The content layer slides right to reveal the nav behind it.
 */
export const mobileNavOpenAtom = atom<boolean>(false);

export const useMobileNavOpen = () => useAtom(mobileNavOpenAtom);
export const useMobileNavOpenValue = () => useAtomValue(mobileNavOpenAtom);
export const useSetMobileNavOpen = () => useSetAtom(mobileNavOpenAtom);
