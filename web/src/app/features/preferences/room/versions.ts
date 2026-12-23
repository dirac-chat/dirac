import type { Capabilities } from '../../../../types/matrix/capabilities';

export type Versions = { preferred: string; all: string[]; unfinished: string[] };

/**
 * The versions a homeserver makes rooms in, the one it prefers first, then
 * the newest; undefined as long as it has not said so: a guess would be a
 * room of an old version, for good.
 */
export const versionsOf = (allowed: Capabilities | undefined): Versions | undefined => {
  const { default: preferred, available } = allowed?.['m.room_versions'] ?? {};
  if (typeof preferred !== 'string') return undefined;
  const stable = available && typeof available === 'object' ? available : {};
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
export const isNewest = (version: string, { all, unfinished }: Versions) =>
  all.every(
    (one) =>
      unfinished.includes(one) ||
      one === version ||
      one.localeCompare(version, undefined, { numeric: true }) < 0
  );
