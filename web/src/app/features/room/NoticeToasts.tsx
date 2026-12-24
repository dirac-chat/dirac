import React, {
  createContext,
  ReactNode,
  useCallback,
  useState,
  useSyncExternalStore,
} from 'react';
import { Box, Button, Icon, IconButton, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
import { useAccount, useSignIn } from '../../../backend/hooks';
import { Announced } from '../../components/Announced';
import {
  dropLastingFailure,
  lastingFailures,
  subscribeLastingFailures,
  tellLastingFailure,
} from '../../state/lastingFailures';
import { Notice, noticesAtom } from '../../state/notices';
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

type ReadFailure = {
  message: string;
  retry?: () => void;
  /** Of something that goes on without its page: told with another account open too. */
  lasts?: boolean;
};
export const ReadFailuresContext = createContext<(key: string, failure?: ReadFailure) => void>(
  () => {}
);

/** Read failures stay with their sign-in across navigation, until dismissed or retried. */
export function ReadFailureToasts({ children }: { children: ReactNode }) {
  const account = useAccount();
  const signIn = useSignIn();
  const [failures, setFailures] = useState(new Map<string, ReadFailure>());
  const lasting = useSyncExternalStore(subscribeLastingFailures, lastingFailures, lastingFailures);
  const reportFailure = useCallback(
    (key: string, failure?: ReadFailure) => {
      if (failure?.lasts) {
        const { message, retry } = failure;
        tellLastingFailure({ account, signIn, key, message, retry });
        return;
      }
      if (!failure) dropLastingFailure({ account, signIn }, key);
      setFailures((current) => {
        if (!failure && !current.has(key)) return current;
        const next = new Map(current);
        if (failure) next.set(key, failure);
        else next.delete(key);
        return next;
      });
    },
    [account, signIn]
  );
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
        {shown.map(({ message }) => message).join(' ')}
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

export function NoticeToasts() {
  const [notices, setNotices] = useAtom(noticesAtom);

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
        <div className={css.DownloadToasts}>
          {notices.map((notice) => (
            <NoticeToastBar key={notice.id} notice={notice} onDismiss={handleDismiss} />
          ))}
        </div>
      )}
    </Announced>
  );
}
