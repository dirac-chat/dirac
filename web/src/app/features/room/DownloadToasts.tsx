import React, { useCallback } from 'react';
import { Box, Button, Icon, IconButton, Icons, Text, Spinner } from 'folds';
import classNames from 'classnames';
import { useAtom } from 'jotai';
import { DownloadTask, abortDownload, downloadTasksAtom } from '../../state/downloads';
import { Announced } from '../../components/Announced';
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
    // How it ended is announced, not each percent on the way there.
    <div className={css.DownloadToast} aria-live={downloading ? 'off' : undefined}>
      <div className={css.DownloadToastRow}>
        {downloading && <Spinner size="100" variant="Secondary" />}
        <Box className={css.DownloadToastText}>
          <Text size="T200" truncate={!task.openUrl}>
            {statusText(task)}
          </Text>
        </Box>
        {task.openUrl && (
          <Button
            as="a"
            href={task.openUrl}
            target="_blank"
            rel="noopener noreferrer"
            variant="Secondary"
            fill="Soft"
            size="300"
            radii="300"
          >
            <Text size="B300">Open Picture</Text>
          </Button>
        )}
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

/** The downloads, above the message box or, `alone`, above what is in its place. */
export function DownloadToasts({ alone }: { alone?: boolean }) {
  const [tasks, setTasks] = useAtom(downloadTasksAtom);

  const handleDismiss = useCallback(
    (id: string) => {
      // X always removes the bar; if a transfer is still running, cancel it too.
      abortDownload(id);
      setTasks((current) => current.filter((t) => t.id !== id));
    },
    [setTasks]
  );

  return (
    // Only the download that ended is announced, not the others again.
    <Announced aria-atomic={false}>
      {tasks.length > 0 && (
        <div className={alone ? css.ToastsAlone : css.DownloadToasts}>
          {tasks.map((task) => (
            <DownloadToastBar key={task.id} task={task} onDismiss={handleDismiss} />
          ))}
        </div>
      )}
    </Announced>
  );
}
