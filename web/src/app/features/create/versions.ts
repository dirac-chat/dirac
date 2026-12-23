import type { Capabilities } from '../../../types/matrix/capabilities';
import type { Option } from '../preferences/controls';

export type RoomVersions = NonNullable<Capabilities['m.room_versions']>;

/** What a room has when the homeserver has not said yet which version it takes. */
const UNTOLD = '11';

export const usualVersion = (versions: RoomVersions | undefined): string =>
  versions?.default ?? UNTOLD;

/** The versions to choose from, the newest first; those still being worked on last. */
export const versionOptions = ({ default: usual, available }: RoomVersions): Option[] => {
  const ids = [...new Set([usual, ...Object.keys(available)])];
  const stable = (id: string) => id === usual || available[id] === 'stable';
  return ids
    .sort(
      (a, b) => Number(stable(b)) - Number(stable(a)) || b.localeCompare(a, 'en', { numeric: true })
    )
    .map((id) => {
      if (id === usual) return { value: id, label: `${id} (usual)` };
      return { value: id, label: stable(id) ? id : `${id} (unstable)` };
    });
};
