/** Runs a task when the tasks before it are done; skipped once its signal aborted. */
export type OneAtATime = <T>(task: () => Promise<T>, signal?: AbortSignal) => Promise<T | null>;

/**
 * Runs tasks one at a time, in the order they were given. A task whose
 * signal aborted before its turn does not run, and gives `null`.
 */
export const oneAtATime = (): OneAtATime => {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(task: () => Promise<T>, signal?: AbortSignal): Promise<T | null> => {
    const run = tail.then(() => (signal?.aborted ? null : task()));
    tail = run.catch(() => undefined);
    return run;
  };
};

/** Tiles on each side of those drawn whose pictures the strip keeps. */
export const GALLERY_KEEP_MARGIN = 8;

/**
 * The tiles of the strip whose pictures to let go: those further than
 * `margin` from the tiles drawn (`first` to `last`), and those that left the
 * strip (index -1). The strip so holds the pictures of the tiles drawn and
 * of `margin` tiles on each side at most; a tile let go loads its picture
 * again when it comes back.
 */
export const tilesToRelease = (
  held: Iterable<[string, number]>,
  first: number,
  last: number,
  margin: number = GALLERY_KEEP_MARGIN
): string[] => {
  const release: string[] = [];
  Array.from(held).forEach(([id, index]) => {
    if (index < 0 || index < first - margin || index > last + margin) release.push(id);
  });
  return release;
};

/**
 * Whether a picture of the gallery shows blurred. Where the host records
 * reveals (`hostReveals`), its `spoiler` alone decides, so that a filter
 * or a hide that comes while the viewer is open blurs a picture revealed
 * before; elsewhere a picture revealed in this viewer (`revealed`) stays so.
 */
export const galleryItemBlurred = (
  item: { id: string; spoiler?: boolean } | undefined,
  revealed: ReadonlySet<string>,
  hostReveals: boolean
): boolean => !!item?.spoiler && (hostReveals || !revealed.has(item.id));
