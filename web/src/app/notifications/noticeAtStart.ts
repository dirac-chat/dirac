import { NoticeOpens, noticeInAddress } from '../../sw-notices';

/**
 * What this page was opened for: the click on a notification that no open
 * page took. The address says it, and loses it before the router reads it.
 */
let opens: NoticeOpens | undefined;

export const captureNoticeAtStart = (): void => {
  const found = noticeInAddress(window.location.href);
  if (!found) return;
  opens = found.opens;
  window.history.replaceState(window.history.state, '', found.rest);
};

/** It once, for the first client on the screen. */
export const takeNoticeAtStart = (): NoticeOpens | undefined => {
  const taken = opens;
  opens = undefined;
  return taken;
};
