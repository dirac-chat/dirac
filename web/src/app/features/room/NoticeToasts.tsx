import React, {
  createContext,
  ReactNode,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box, Button, Icon, IconButton, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
import { useAccount } from '../../../backend/hooks';
import { Announced } from '../../components/Announced';
import { NOTICE_MS, NoticePlaceContext } from '../../hooks/useNotice';
import {
  dropLastingFailure,
  lastingFailures,
  subscribeLastingFailures,
} from '../../state/lastingFailures';
import { Notice, noticesAtom, showNoticesOf } from '../../state/notices';
// Reuse the download toast styling so the two bar systems are visually identical.
import * as css from './DownloadToasts.css';

const iconForStatus = (status: Notice['status']) => {
  switch (status) {
    case 'error':
      return Icons.Warning;
    case 'success':
      return Icons.Check;
    default:
      return Icons.Info;
  }
};

export function NoticeToastBar({
  notice,
  whose,
  onDismiss,
  action,
}: {
  notice: Notice;
  /** The account it is about, where that is not the open one. */
  whose?: string;
  onDismiss: (id: string) => void;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className={css.DownloadToast}>
      <div className={css.DownloadToastRow}>
        <Icon src={iconForStatus(notice.status)} size="100" />
        <Box className={css.DownloadToastText} direction="Column">
          <Text size="T200">{notice.message}</Text>
          {whose && (
            <Text size="T200" priority="300" truncate>
              {whose}
            </Text>
          )}
        </Box>
        {action && (
          <Button size="300" radii="300" variant="Secondary" fill="Soft" onClick={action.onClick}>
            <Text as="span" size="B300">
              {action.label}
            </Text>
          </Button>
        )}
        <IconButton
          variant="SurfaceVariant"
          size="300"
          radii="300"
          onClick={() => onDismiss(notice.id)}
          aria-label="Dismiss"
        >
          <Icon src={Icons.Cross} size="50" />
        </IconButton>
      </div>
    </div>
  );
}

type ReadFailure = { message: string; retry?: () => void };
export const ReadFailuresContext = createContext<(key: string, failure?: ReadFailure) => void>(
  () => {}
);

/**
 * Read failures stay with their sign-in across navigation, until dismissed or
 * retried. What failed without its page stands with them, of every account.
 */
export function ReadFailureToasts({ children }: { children: ReactNode }) {
  const account = useAccount();
  const [failures, setFailures] = useState(new Map<string, ReadFailure>());
  const lasting = useSyncExternalStore(subscribeLastingFailures, lastingFailures, lastingFailures);
  const reportFailure = useCallback((key: string, failure?: ReadFailure) => {
    setFailures((current) => {
      if (!failure && !current.has(key)) return current;
      const next = new Map(current);
      if (failure) next.set(key, failure);
      else next.delete(key);
      return next;
    });
  }, []);
  const shown = [
    ...Array.from(failures, ([key, { message, retry }]) => ({
      id: key,
      message,
      retry,
      whose: undefined,
      dismiss: () => reportFailure(key),
    })),
    ...lasting.map((one) => ({
      id: JSON.stringify([one.account, one.signIn, one.key]),
      message: one.message,
      retry: one.retry,
      whose: one.account === account ? undefined : one.account,
      dismiss: () => dropLastingFailure(one, one.key),
    })),
  ];

  return (
    <ReadFailuresContext.Provider value={reportFailure}>
      {children}
      <div className={css.ReadAnnouncement} role="status" aria-atomic="true">
        {shown.map(({ message, whose }) => (whose ? `${message} ${whose}` : message)).join(' ')}
      </div>
      {shown.length > 0 && (
        <div className={css.ReadToasts}>
          {shown.map(({ id, message, retry, whose, dismiss }) => (
            <NoticeToastBar
              key={id}
              notice={{ id, message, status: 'error' }}
              whose={whose}
              action={retry && { label: 'Retry', onClick: retry }}
              onDismiss={dismiss}
            />
          ))}
        </div>
      )}
    </ReadFailuresContext.Provider>
  );
}

const ANNOUNCER_MS = 100;
/** The notices that have been seen and linger, by ID. */
const lingering = new Set<string>();

/** The notices of the room it is in, above the message box or, `alone`, above what is in its place. */
export function NoticeToasts({ alone }: { alone?: boolean }) {
  const [everyNotice, setNotices] = useAtom(noticesAtom);
  const place = useContext(NoticePlaceContext);
  useLayoutEffect(() => (place === undefined ? undefined : showNoticesOf(place)), [place]);
  // One that waited for the user comes a moment after what announces it: a
  // screen reader says nothing of a region that comes with its text.
  const [there, setThere] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setThere(true), ANNOUNCER_MS);
    return () => window.clearTimeout(timer);
  }, []);
  const notices = there ? everyNotice.filter((notice) => notice.place === place) : [];
  useEffect(() => {
    notices.forEach(({ id, stays }) => {
      if (stays || place === undefined || lingering.has(id)) return;
      lingering.add(id);
      window.setTimeout(() => {
        lingering.delete(id);
        setNotices((current) => current.filter((n) => n.id !== id));
      }, NOTICE_MS);
    });
  });

  const handleDismiss = useCallback(
    (id: string) => {
      setNotices((current) => current.filter((n) => n.id !== id));
    },
    [setNotices]
  );

  return (
    // Only the notice that is new is announced, not those above it again.
    <Announced aria-atomic={false}>
      {notices.length > 0 && (
        <div className={alone ? css.ToastsAlone : css.DownloadToasts}>
          {notices.map((notice) => (
            <NoticeToastBar key={notice.id} notice={notice} onDismiss={handleDismiss} />
          ))}
        </div>
      )}
    </Announced>
  );
}
