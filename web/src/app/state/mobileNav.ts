import { atom, useAtom, useAtomValue, useSetAtom } from 'jotai';

/**
 * Whether the mobile navigation panel is visually revealed.
 * This is purely visual state — it does NOT change the URL or deselect any channel.
 * The content layer slides right to reveal the nav behind it.
 */
export const mobileNavOpenAtom = atom<boolean>(false);

/**
 * Width (px) of the content sliver that stays visible at the right edge while
 * the nav is open — Discord-style. It gives the open nav a visible "there is
 * a timeline to go back to" cue, a tap target (the scrim) to close it, and
 * a natural place to start the swipe-left that brings the content back.
 * Shared by the layout CSS (nav layer width) and the swipe hook (travel).
 */
export const MOBILE_NAV_PEEK_PX = 56;

/** How far the content layer travels to fully reveal the nav. */
export const getMobileNavTravel = (): number => Math.max(0, window.innerWidth - MOBILE_NAV_PEEK_PX);

export const useMobileNavOpen = () => useAtom(mobileNavOpenAtom);
export const useMobileNavOpenValue = () => useAtomValue(mobileNavOpenAtom);
export const useSetMobileNavOpen = () => useSetAtom(mobileNavOpenAtom);
