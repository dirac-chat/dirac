import { hasEarlierRoute, hasOpenModalHistory } from '../../hooks/useModalHistoryClose';

let clientBack: (() => boolean) | undefined;

export const setClientBackHandler = (back: () => boolean): (() => void) => {
  clientBack = back;
  return () => {
    if (clientBack === back) clientBack = undefined;
  };
};

/** Handles a committed system Back against the surface visible now. */
export const handleAndroidBack = (): boolean => {
  if (hasOpenModalHistory()) {
    window.history.back();
    return true;
  }
  if (clientBack) return clientBack();
  if (!hasEarlierRoute(window.history.state)) return false;
  window.history.back();
  return true;
};
