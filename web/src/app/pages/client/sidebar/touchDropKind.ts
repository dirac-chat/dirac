/** Where a dragged rail item goes relative to the item it is dropped on. */
export type TouchDropKind = 'reorder-above' | 'reorder-below' | 'make-child';

/** Where in `target` a finger at height `y` drops, of the `allowed` kinds. */
export const dropKindAt = (
  allowed: TouchDropKind[],
  rect: { top: number; height: number },
  y: number
): TouchDropKind | undefined => {
  if (allowed.length === 0) return undefined;
  if (allowed.length === 1) return allowed[0];
  const at = rect.height > 0 ? (y - rect.top) / rect.height : 0.5;
  if (allowed.includes('make-child')) {
    if (at < 0.25 && allowed.includes('reorder-above')) return 'reorder-above';
    if (at > 0.75 && allowed.includes('reorder-below')) return 'reorder-below';
    return 'make-child';
  }
  if (at < 0.5 && allowed.includes('reorder-above')) return 'reorder-above';
  return allowed.includes('reorder-below') ? 'reorder-below' : allowed[0];
};
