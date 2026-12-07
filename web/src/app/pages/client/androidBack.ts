import { hasEarlierRoute, hasOpenModalHistory } from '../../hooks/useModalHistoryClose';

let clientBack: (() => boolean) | undefined;

export const setClientBackHandler = (back: () => boolean): (() => void) => {
  clientBack = back;
  return () => {
    if (clientBack === back) clientBack = undefined;
  };
};

let overlayBack: (() => boolean) | undefined;

/**
 * A surface over the whole client whose history entries are addresses of
 * its own, as Add Account is: Back goes to it before the client's layout.
 */
export const setOverlayBackHandler = (back: () => boolean): (() => void) => {
  overlayBack = back;
  return () => {
    if (overlayBack === back) overlayBack = undefined;
  };
};

/** Handles a committed system Back against the surface visible now. */
export const handleAndroidBack = (): boolean => {
  if (hasOpenModalHistory()) {
    window.history.back();
    return true;
  }
  if (overlayBack) return overlayBack();
  if (clientBack) return clientBack();
  if (!hasEarlierRoute(window.history.state)) return false;
  window.history.back();
  return true;
};
