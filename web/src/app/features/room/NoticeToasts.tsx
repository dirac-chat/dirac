import React, { createContext, ReactNode, useCallback, useState } from 'react';
import { Box, Button, Icon, IconButton, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
import { Announced } from '../../components/Announced';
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
  onDismiss,
  action,
}: {
  notice: Notice;
  onDismiss: (id: string) => void;
  action?: { label: string; onClick: () => void };
}) {
  return (
    <div className={css.DownloadToast}>
      <div className={css.DownloadToastRow}>
        <Icon src={iconForStatus(notice.status)} size="100" />
        <Box className={css.DownloadToastText}>
          <Text size="T200">{notice.message}</Text>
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

/** Read failures stay with their sign-in across navigation, until dismissed or retried. */
export function ReadFailureToasts({ children }: { children: ReactNode }) {
  const [failures, setFailures] = useState(new Map<string, ReadFailure>());
  const reportFailure = useCallback((key: string, failure?: ReadFailure) => {
    setFailures((current) => {
      if (!failure && !current.has(key)) return current;
      const next = new Map(current);
      if (failure) next.set(key, failure);
      else next.delete(key);
      return next;
    });
  }, []);

  return (
    <ReadFailuresContext.Provider value={reportFailure}>
      {children}
      <div className={css.ReadAnnouncement} role="status" aria-atomic="true">
        {Array.from(failures.values(), ({ message }) => message).join(' ')}
      </div>
      {failures.size > 0 && (
        <div className={css.ReadToasts}>
          {Array.from(failures, ([key, { message, retry }]) => (
            <NoticeToastBar
              key={key}
              notice={{ id: key, message, status: 'error' }}
              action={retry && { label: 'Retry', onClick: retry }}
              onDismiss={reportFailure}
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
