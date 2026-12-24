import type { DownloadTask } from '../../state/downloads';
import { nameInWords } from '../../utils/nameInWords';

/** What a download's bar says. */
export const statusText = (task: DownloadTask): string => {
  const filename = nameInWords(task.filename);
  switch (task.status) {
    case 'done':
      return `Downloaded ${filename}`;
    case 'error':
      // The reason, when there is one: the homeserver's or the system's.
      return task.error
        ? `Failed to download ${filename}: ${task.error}`
        : `Failed to download ${filename}`;
    case 'cancelled':
      return `Canceled ${filename}`;
    default: {
      if (typeof task.total === 'number' && task.total > 0) {
        const pct = Math.min(100, Math.round((task.received / task.total) * 100));
        return `Downloading ${filename} — ${pct}%`;
      }
      return `Downloading ${filename}`;
    }
  }
};
