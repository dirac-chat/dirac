import type { Capabilities } from '../../../../types/matrix/capabilities';

/** The versions a homeserver makes rooms in, the one it prefers first, then the newest. */
export const versionsOf = (
  allowed: Capabilities | undefined
): { preferred: string; all: string[]; unfinished: string[] } => {
  const { default: named, available } = allowed?.['m.room_versions'] ?? {};
  const stable = available && typeof available === 'object' ? available : {};
  const preferred = typeof named === 'string' ? named : '1';
  const others = Object.keys(stable)
    .filter((one) => one !== preferred)
    .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
  return {
    preferred,
    all: [preferred, ...others],
    unfinished: others.filter((one) => stable[one] !== 'stable'),
  };
};

/** Whether no finished version of the homeserver's is newer than this one. */
export const isNewest = (version: string, { all, unfinished }: ReturnType<typeof versionsOf>) =>
  all.every(
    (one) =>
      unfinished.includes(one) ||
      one === version ||
      one.localeCompare(version, undefined, { numeric: true }) < 0
  );
