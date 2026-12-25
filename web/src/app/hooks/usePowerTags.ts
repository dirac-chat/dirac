import { useCallback, useMemo } from 'react';
import { useAccount, useStreamItem } from '../../backend/hooks';
import type { RoomDetails } from '../../backend/protocol.gen';
import { MemberPowerTag, StateEvent } from '../../types/matrix/room';
import colorMXID from '../../util/colorMXID';
import { accessibleColor } from '../plugins/color';
import { powerTagIconSrc } from '../utils/powerTagIcon';
import { useMediaUrl } from './useMediaClient';
import { IPowerLevels, readPowerLevel } from './usePowerLevels';
import { PowerLevelTags, getPowerLevelTag, makePowerLevelTags } from './usePowerLevelTags';
import { useRoomCreatorsTag } from './useRoomCreatorsTag';
import { levelsOf, usePrivilegedCreators } from './useRoomDetails';
import { useTheme } from './useTheme';

/** What a room calls its levels, as it changes; the same object until it does. */
export const usePowerTags = (roomId: string, levels: IPowerLevels): PowerLevelTags => {
  const state = useStreamItem(
    'roomState',
    { roomId, type: StateEvent.PowerLevelTags },
    useAccount(),
    ''
  );
  const content = state?.content;
  return useMemo(() => makePowerLevelTags(content, levels), [content, levels]);
};

/** Gives a person's role: that of their level, or the creators' own for `creators`. */
export const useGetPowerTag = (
  roomId: string,
  creators: Set<string>,
  levels: IPowerLevels
): ((userId: string) => MemberPowerTag) => {
  const tags = usePowerTags(roomId, levels);
  const creatorsTag = useRoomCreatorsTag();
  return useCallback(
    (userId) =>
      creators.has(userId)
        ? creatorsTag
        : getPowerLevelTag(tags, readPowerLevel.user(levels, userId)),
    [creators, creatorsTag, tags, levels]
  );
};

/** What the room gives a sender beside their name and picture. */
export type SenderLook = {
  /** For `useNameColor` alone. */
  color?: string;
  /** An emoji, or the address of a picture on the account's homeserver. */
  tagIcon?: string;
  tagName: string;
  /** Whether they stand above the room's ordinary people. */
  ranked?: boolean;
};

/**
 * Gives how a sender looks in a room. With `ownColors` everybody has a color
 * of their own, whatever their role. Until the room's details are there all
 * are ordinary members.
 */
export const useSenderLook = (
  roomId: string,
  details: RoomDetails | undefined,
  ownColors: boolean
): ((userId: string) => SenderLook) => {
  const levels = levelsOf(details);
  const creators = usePrivilegedCreators(details);
  const tagOf = useGetPowerTag(roomId, creators, levels);
  const mediaUrl = useMediaUrl();
  const { kind } = useTheme();

  // Hundreds of rows ask, and few roles have a color.
  const readable = useMemo(() => {
    const known = new Map<string, string>();
    return (color: string): string => {
      const found = known.get(color) ?? accessibleColor(kind, color);
      known.set(color, found);
      return found;
    };
  }, [kind]);

  return useCallback(
    (userId) => {
      const tag = tagOf(userId);
      const roleColor = tag.color && readable(tag.color);
      const ordinary = readPowerLevel.user(levels, undefined);
      return {
        color: ownColors ? colorMXID(userId) : roleColor || undefined,
        tagIcon: powerTagIconSrc(mediaUrl, tag.icon),
        tagName: tag.name,
        ranked: creators.has(userId) || readPowerLevel.user(levels, userId) > ordinary,
      };
    },
    [tagOf, readable, levels, creators, ownColors, mediaUrl]
  );
};
