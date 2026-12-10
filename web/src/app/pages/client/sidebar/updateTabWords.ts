export type UpdateTabState = 'available' | 'urgent' | 'reloading' | 'waiting';

/** The build waiting on the site, as the update monitor knows it. */
export type WaitingBuild = { version: string | null; builtAt: number | null };

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

/** How long ago a build was made, in words ("20 minutes ago"). */
export function builtAgo(builtAt: number, now: number): string {
  const age = Math.max(0, now - builtAt);
  if (age < MINUTE) return 'just now';
  const say = (count: number, unit: string) => `${count} ${unit}${count === 1 ? '' : 's'} ago`;
  if (age < HOUR) return say(Math.floor(age / MINUTE), 'minute');
  if (age < DAY) return say(Math.floor(age / HOUR), 'hour');
  return say(Math.floor(age / DAY), 'day');
}

/**
 * What the tile says, in its tooltip and to a screen reader. A version is
 * named only when the waiting build has another version than the one
 * running: a build of the same version (a staging deployment, a rebuilt
 * release) is told apart by when it was made instead.
 */
export function updateTabWords(
  state: UpdateTabState,
  waiting: WaitingBuild,
  running: string,
  /** An asset failed to load, or (`backend`) the backend went to a newer build. */
  failed: boolean | 'backend',
  now: number
): { title: string; detail: string } {
  const newVersion = waiting.version && waiting.version !== running ? waiting.version : null;
  const ago = waiting.builtAt ? builtAgo(waiting.builtAt, now) : null;
  switch (state) {
    case 'reloading':
      return {
        title: 'Updating',
        detail: newVersion ? `Reloading into Dirac ${newVersion}` : 'Reloading into the update',
      };
    case 'waiting':
      return {
        title: 'Updating',
        detail: 'Waiting for messages and files still being sent, then reloading',
      };
    case 'urgent': {
      if (failed === 'backend') {
        return {
          title: 'Reload to Update',
          detail: 'Dirac was updated. Reload this tab to go on.',
        };
      }
      if (failed) {
        return {
          title: 'Reload to Update',
          detail: 'Part of Dirac failed to load. Reload to keep it working.',
        };
      }
      const what = newVersion
        ? `Dirac ${newVersion} is out.`
        : `Dirac was updated${ago ? ` ${ago}` : ''}.`;
      return {
        title: 'Reload to Update',
        detail: `${what} Reload soon: parts of the version open here may stop loading.`,
      };
    }
    default: {
      let what = 'Dirac was updated';
      if (newVersion) what = `Dirac ${newVersion}`;
      else if (ago) what = `Built ${ago}`;
      return { title: 'Update Ready', detail: `${what} · Click to reload` };
    }
  }
}
