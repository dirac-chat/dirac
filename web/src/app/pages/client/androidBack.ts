import { hasEarlierRoute, hasOpenModalHistory } from '../../hooks/useModalHistoryClose';

let clientBack: (() => boolean) | undefined;

export const setClientBackHandler = (back: () => boolean): (() => void) => {
  clientBack = back;
  return () => {
    if (clientBack === back) clientBack = undefined;
  };
};

const overlayBack: Array<{ back: () => boolean; beforeModalHistory: boolean }> = [];

/**
 * A surface over the whole client, such as Add Account. An overlay drawn
 * above existing dialogs handles Back before those dialogs' history.
 */
export const setOverlayBackHandler = (
  back: () => boolean,
  { beforeModalHistory = false }: { beforeModalHistory?: boolean } = {}
): (() => void) => {
  const entry = { back, beforeModalHistory };
  overlayBack.push(entry);
  return () => {
    const index = overlayBack.indexOf(entry);
    if (index >= 0) overlayBack.splice(index, 1);
  };
};

/** Handles a committed system Back against the surface visible now. */
export const handleAndroidBack = (): boolean => {
  const overlay = overlayBack[overlayBack.length - 1];
  if (overlay?.beforeModalHistory) return overlay.back();
  if (hasOpenModalHistory()) {
    window.history.back();
    return true;
  }
  if (overlay) return overlay.back();
  if (clientBack) return clientBack();
  if (!hasEarlierRoute(window.history.state)) return false;
  window.history.back();
  return true;
};
