import type { Capabilities } from '../../../types/matrix/capabilities';

/** The banner's name in a profile, by MSC4427: to be, and until it is accepted. */
const ACCEPTED = 'm.banner_url';
const UNSTABLE = 'chat.commet.profile_banner';
/** Where it is looked for, the first that has one counts. */
const READ = [ACCEPTED, UNSTABLE];
/** The name it is written under. */
export const WRITTEN = UNSTABLE;

export type Profile = Record<string, unknown> | null | undefined;

const isMedia = (value: unknown): value is string =>
  typeof value === 'string' && value.startsWith('mxc://');

/** The `mxc:` address of a profile's banner. */
export const bannerOf = (profile: Profile): string | undefined =>
  READ.map((name) => profile?.[name]).find(isMedia);

/**
 * The names a new banner is written under. One that is read before the usual
 * name and stands in the profile already would hide the new banner.
 */
export const namesToWrite = (profile: Profile): string[] =>
  READ.filter((name) => name === WRITTEN || (!!profile && name in profile));

/** The names to delete, so that no banner is left. */
export const namesToDelete = (profile: Profile): string[] =>
  READ.filter((name) => !!profile && name in profile);

type Fields = { enabled?: boolean; allowed?: string[]; disallowed?: string[] };
const FIELDS = ['m.profile_fields', 'uk.tcpip.msc4133.profile_fields'];

/** Whether the homeserver keeps more of a profile than name and picture; it may not have said. */
export const hasProfileFields = (capabilities: Capabilities): boolean =>
  Object.keys(capabilities).length === 0 || FIELDS.some((name) => name in capabilities);

/** Whether the homeserver lets its users set a banner. */
export const maySetBanner = (capabilities: Capabilities): boolean => {
  const fields = (capabilities as Record<string, unknown>)[FIELDS[0]] as Fields | undefined;
  if (!fields || fields.enabled === false) return false;
  if (fields.allowed) return fields.allowed.includes(WRITTEN);
  return !fields.disallowed?.includes(WRITTEN);
};
