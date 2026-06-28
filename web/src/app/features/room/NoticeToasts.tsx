import React, { useCallback } from 'react';
import { Box, Icon, IconButton, Icons, Text } from 'folds';
import { useAtom } from 'jotai';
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

function NoticeToastBar({
  notice,
  onDismiss,
}: {
  notice: Notice;
  onDismiss: (id: string) => void;
}) {
  return (
    <div className={css.DownloadToast}>
      <div className={css.DownloadToastRow}>
        <Icon src={iconForStatus(notice.status)} size="100" />
        <Box className={css.DownloadToastText}>
          <Text size="T200">{notice.message}</Text>
        </Box>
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

export function NoticeToasts() {
  const [notices, setNotices] = useAtom(noticesAtom);

  const handleDismiss = useCallback(
    (id: string) => {
      setNotices((current) => current.filter((n) => n.id !== id));
    },
    [setNotices]
  );

  if (notices.length === 0) return null;

  return (
    <div className={css.DownloadToasts}>
      {notices.map((notice) => (
        <NoticeToastBar key={notice.id} notice={notice} onDismiss={handleDismiss} />
      ))}
    </div>
  );
}
