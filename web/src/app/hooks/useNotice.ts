import { useCallback } from 'react';
import { useSetAtom } from 'jotai';
import { NoticeStatus, noticesAtom, nextNoticeId } from '../state/notices';

// How long a notice bar lingers before removing itself. Matches the download
// toasts' AUTO_DISMISS_MS so the two feel like one system.
const AUTO_DISMISS_MS = 4000;

// Returns a stable callback that pushes a self-dismissing notice bar above the
// composer. See `state/notices.ts`. One that `stays` waits for the user to
// close it: it holds something that is nowhere else.
export const usePushNotice = (): ((
  message: string,
  status?: NoticeStatus,
  stays?: boolean
) => void) => {
  const setNotices = useSetAtom(noticesAtom);

  return useCallback(
    (message: string, status: NoticeStatus = 'info', stays = false) => {
      const id = nextNoticeId();
      setNotices((notices) => [{ id, message, status }, ...notices]);
      if (stays) return;
      window.setTimeout(() => {
        setNotices((notices) => notices.filter((n) => n.id !== id));
      }, AUTO_DISMISS_MS);
    },
    [setNotices]
  );
};
