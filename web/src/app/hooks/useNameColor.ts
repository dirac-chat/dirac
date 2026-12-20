import { UserRef } from '../../backend/protocol.gen';
import { useLastKnownPortrait } from '../utils/currentPortraits';
import { NameLook, nameColorOf, takesPictureColor } from '../utils/nameColorRule';
import { namePictureUrl } from '../utils/nameHue';
import { useMember } from './useMembers';
import { usePictureNameColor } from './usePictureNameColor';

/**
 * The color of a person's name, the same wherever a room draws it (the rule
 * is `nameColorOf`): `look` is what the room gives them (`useSenderLook`),
 * `pictureMxc` their current picture (`namePictureUrl`). A picture's color
 * is kept per picture and sign-in, so a name already colored elsewhere on
 * screen has its color in the first frame. `drawn: false` reads no picture
 * for a name that is not shown.
 */
export const useNameColor = (
  look: NameLook | undefined,
  pictureMxc: string | undefined,
  drawn = true
): string | undefined =>
  nameColorOf(look, usePictureNameColor(pictureMxc, drawn && takesPictureColor(look)));

/**
 * `useNameColor` for a member of `roomId`, with their picture found as the
 * timeline finds it: the member list's, else the last one it had, else the
 * one `eventProfile` carries (an event's, sent at `ts`).
 */
export const useMemberNameColor = (
  roomId: string,
  userId: string | undefined,
  look: NameLook | undefined,
  eventProfile?: Pick<UserRef, 'avatarUrl'>,
  ts?: number
): string | undefined => {
  const member = useMember(roomId, userId ?? '');
  const lastPortrait = useLastKnownPortrait(roomId, userId, member, ts);
  return useNameColor(
    look,
    userId === undefined ? undefined : namePictureUrl(member, eventProfile, lastPortrait),
    userId !== undefined
  );
};
