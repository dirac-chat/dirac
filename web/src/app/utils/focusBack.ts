import { returnPlace } from './dialogFocus';

/**
 * Focuses what stands in a room's row where `place` stood: in the same room's
 * row, wherever it stands by then, or else the row that took its place.
 * Looked up now, while the row is still there; the function returned does it
 * later, and says whether there was a row.
 */
export const focusInRow = (place: Element | null): (() => boolean) => {
  const row = place?.closest('[data-room-id]');
  const list = row?.closest('[data-room-list]');
  if (!row || !list) return () => false;
  const rows = () => Array.from(list.querySelectorAll('[data-room-id]'));
  const roomId = row.getAttribute('data-room-id');
  const index = rows().indexOf(row);
  const button = place?.closest('button')?.getAttribute('aria-label');
  return () => {
    if (!list.isConnected) return false;
    const left = rows();
    const same = left.find((one) => one.getAttribute('data-room-id') === roomId);
    const next = same ?? left[Math.min(index, left.length - 1)];
    const link = next?.querySelector<HTMLElement>('a[href]');
    if (!link) return false;
    link.focus();
    // A row shows its button only once it has the focus.
    if (same && button) {
      window.setTimeout(() => {
        if (document.activeElement !== link) return;
        Array.from(same.querySelectorAll('button'))
          .find((one) => one.getAttribute('aria-label') === button)
          ?.focus();
      });
    }
    return true;
  };
};

/**
 * Gives the focus back to `before` once what had it is gone from the page, a
 * menu or a row: called as that goes. What takes the focus itself meanwhile,
 * as a dialog the menu opened, keeps it.
 */
export const giveFocusBack = (before: Element | null): void => {
  const inRow = focusInRow(before);
  window.setTimeout(() => {
    if (document.activeElement !== document.body) return;
    const there = before?.isConnected && before.getClientRects().length > 0;
    if (!there && inRow()) return;
    returnPlace(null, before)?.focus();
  });
};
