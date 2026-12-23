// The place beside the timeline holds one thing at a time: the members, the
// results of a search, the messages that mention the user, or the pinned
// ones. The last two stand in the room's address, over a search that may be
// open there: closed, they give it back.

/** What of the room's messages stands beside it, or over it as a page. */
export const BESIDE_PARAM = 'beside';
export type Beside = 'mentions' | 'pins';

export const besideOf = (params: URLSearchParams): Beside | undefined => {
  const what = params.get(BESIDE_PARAM);
  return what === 'mentions' || what === 'pins' ? what : undefined;
};

/** The address with `what` in the place, or with what was there before it. */
export const withBeside = (params: URLSearchParams, what?: Beside): URLSearchParams => {
  const next = new URLSearchParams(params);
  if (what) next.set(BESIDE_PARAM, what);
  else next.delete(BESIDE_PARAM);
  return next;
};
