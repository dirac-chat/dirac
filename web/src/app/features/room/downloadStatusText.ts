import type { DownloadTask } from '../../state/downloads';

/** What a download's bar says. */
export const statusText = (task: DownloadTask): string => {
  switch (task.status) {
    case 'done':
      return `Downloaded ${task.filename}`;
    case 'error':
      // The reason, when there is one: the homeserver's or the system's.
      return task.error
        ? `Failed to download ${task.filename}: ${task.error}`
        : `Failed to download ${task.filename}`;
    case 'cancelled':
      return `Cancelled ${task.filename}`;
    default: {
      if (typeof task.total === 'number' && task.total > 0) {
        const pct = Math.min(100, Math.round((task.received / task.total) * 100));
        return `Downloading ${task.filename} — ${pct}%`;
      }
      return `Downloading ${task.filename}`;
    }
  }
};
