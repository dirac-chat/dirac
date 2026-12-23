import type { Profile } from '../features/places/profileBanner';

/** The name and picture a profile gives a person, for someone a room does not know. */
export const personOf = (profile: Profile): { displayName?: string; avatarUrl?: string } => {
  const { displayname: name, avatar_url: picture } = profile ?? {};
  return {
    displayName: typeof name === 'string' && name !== '' ? name : undefined,
    avatarUrl: typeof picture === 'string' && picture.startsWith('mxc://') ? picture : undefined,
  };
};
