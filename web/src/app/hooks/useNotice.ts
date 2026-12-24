import { createContext, useCallback, useContext } from 'react';
import { useSetAtom } from 'jotai';
import { NoticeStatus, noticePlaceOnScreen, noticesAtom, nextNoticeId } from '../state/notices';

// How long a notice bar lingers before removing itself. Matches the download
// toasts' AUTO_DISMISS_MS so the two feel like one system.
export const NOTICE_MS = 4000;

/** The room everything inside it is about, by `noticePlace`. */
export const NoticePlaceContext = createContext<string | undefined>(undefined);

type NoticeOptions = {
  /** It waits for the user to close it: it holds something that is nowhere else. */
  stays?: boolean;
  /** The room it is about, when it is not the one it is said in. */
  place?: string;
};

// Returns a stable callback that pushes a self-dismissing notice bar above the
// composer of the room it is about: the one it is said in, or else the one on
// screen. See `state/notices.ts`.
export const usePushNotice = (): ((
  message: string,
  status?: NoticeStatus,
  options?: NoticeOptions
) => void) => {
  const setNotices = useSetAtom(noticesAtom);
  const room = useContext(NoticePlaceContext);

  return useCallback(
    (
      message: string,
      status: NoticeStatus = 'info',
      { stays, place: about }: NoticeOptions = {}
    ) => {
      const id = nextNoticeId();
      const place = about ?? room ?? noticePlaceOnScreen();
      setNotices((notices) => [{ id, message, status, place, stays }, ...notices]);
      // One of a room lingers from when it is seen there (`NoticeToasts`).
      if (stays || place !== undefined) return;
      window.setTimeout(() => {
        setNotices((notices) => notices.filter((n) => n.id !== id));
      }, NOTICE_MS);
    },
    [setNotices, room]
  );
};
