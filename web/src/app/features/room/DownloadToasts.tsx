import React, { useCallback } from 'react';
import { Box, Icon, IconButton, Icons, Text, Spinner } from 'folds';
import classNames from 'classnames';
import { useAtom } from 'jotai';
import { DownloadTask, abortDownload, downloadTasksAtom } from '../../state/downloads';
import * as css from './DownloadToasts.css';
import { statusText } from './downloadStatusText';

function DownloadToastBar({
  task,
  onDismiss,
}: {
  task: DownloadTask;
  onDismiss: (id: string) => void;
}) {
  const downloading = task.status === 'downloading';
  const determinate = typeof task.total === 'number' && task.total > 0;
  const percent = determinate
    ? Math.min(100, Math.round((task.received / (task.total as number)) * 100))
    : 100;

  return (
    <div className={css.DownloadToast}>
      <div className={css.DownloadToastRow}>
        {downloading && <Spinner size="100" variant="Secondary" />}
        {/* How it ended is announced, not each percent on the way there. */}
        <Box
          className={css.DownloadToastText}
          role="status"
          aria-live={downloading ? 'off' : 'polite'}
        >
          <Text size="T200" truncate>
            {statusText(task)}
          </Text>
        </Box>
        <IconButton
          // Red while downloading to signal that clicking cancels the transfer;
          // neutral once finished, where dismissing is purely visual.
          variant={downloading ? 'Critical' : 'SurfaceVariant'}
          size="300"
          radii="300"
          onClick={() => onDismiss(task.id)}
          aria-label={downloading ? 'Cancel download' : 'Dismiss'}
        >
          <Icon src={Icons.Cross} size="50" />
        </IconButton>
      </div>
      <div className={css.DownloadProgressTrack}>
        <div
          className={classNames(
            css.DownloadProgressFill,
            downloading && !determinate && css.DownloadProgressIndeterminate,
            task.status === 'done' && css.DownloadProgressDone,
            task.status === 'error' && css.DownloadProgressError
          )}
          style={downloading && !determinate ? undefined : { width: `${percent}%` }}
        />
      </div>
    </div>
  );
}

export function DownloadToasts() {
  const [tasks, setTasks] = useAtom(downloadTasksAtom);

  const handleDismiss = useCallback(
    (id: string) => {
      // X always removes the bar; if a transfer is still running, cancel it too.
      abortDownload(id);
      setTasks((current) => current.filter((t) => t.id !== id));
    },
    [setTasks]
  );

  if (tasks.length === 0) return null;

  return (
    <div className={css.DownloadToasts}>
      {tasks.map((task) => (
        <DownloadToastBar key={task.id} task={task} onDismiss={handleDismiss} />
      ))}
    </div>
  );
}
