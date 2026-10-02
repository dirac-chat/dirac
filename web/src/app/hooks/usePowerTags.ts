import { useCallback, useMemo } from 'react';
import { useAccount, useStreamItem } from '../../backend/hooks';
import { MemberPowerTag, MemberPowerTagIcon, StateEvent } from '../../types/matrix/room';
import { IPowerLevels, readPowerLevel } from './usePowerLevels';
import { getPowerLevelTag, makePowerLevelTags, PowerLevelTags } from './usePowerLevelTags';
import { useRoomCreatorsTag } from './useRoomCreatorsTag';

/** The names and colors a room gives its power levels, with the defaults. */
export const usePowerTags = (roomId: string, powerLevels: IPowerLevels): PowerLevelTags => {
  const event = useStreamItem(
    'roomState',
    { roomId, type: StateEvent.PowerLevelTags },
    useAccount(),
    ''
  );
  const content = event?.content;
  return useMemo(
    () =>
      makePowerLevelTags(
        content && typeof content === 'object' ? (content as PowerLevelTags) : undefined,
        powerLevels
      ),
    [content, powerLevels]
  );
};

/** Finds the tag of a user in a room: the creators' own, or their level's. */
export const useGetPowerTag = (
  roomId: string,
  creators: Set<string>,
  powerLevels: IPowerLevels
): ((userId: string) => MemberPowerTag) => {
  const creatorsTag = useRoomCreatorsTag();
  const powerTags = usePowerTags(roomId, powerLevels);

  return useCallback(
    (userId) => {
      if (creators.has(userId)) return creatorsTag;
      return getPowerLevelTag(powerTags, readPowerLevel.user(powerLevels, userId));
    },
    [creators, creatorsTag, powerLevels, powerTags]
  );
};

/** What to show for a tag's icon: an emoji, or the address of its picture. */
export const powerTagIconSrc = (
  mediaUrl: (mxc: string | undefined, size?: number) => string | undefined,
  icon: MemberPowerTagIcon
): string | undefined =>
  icon?.key?.startsWith('mxc://') ? mediaUrl(icon.key, 96) ?? '🌻' : icon?.key;
