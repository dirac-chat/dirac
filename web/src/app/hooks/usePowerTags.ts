import { useCallback, useMemo } from 'react';
import { useAccount, useStreamItem } from '../../backend/hooks';
import { RoomDetails } from '../../backend/protocol.gen';
import colorMXID from '../../util/colorMXID';
import { accessibleColor } from '../plugins/color';
import { useMediaUrl } from './useMediaClient';
import { useTheme } from './useTheme';
import { MemberPowerTag, MemberPowerTagIcon, StateEvent } from '../../types/matrix/room';
import { IPowerLevels, readPowerLevel } from './usePowerLevels';
import { getPowerLevelTag, makePowerLevelTags, PowerLevelTags } from './usePowerLevelTags';
import { useRoomCreatorsTag } from './useRoomCreatorsTag';
import { usePrivilegedCreators } from './useRoomDetails';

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

/** How a message shows who sent it. */
export type SenderLook = {
  /** The color of the name; `undefined` for the text's own. */
  color?: string;
  /** The icon of the sender's power tag: an emoji, or the address of a picture. */
  tagIcon?: string;
  /** The name of the sender's power tag. */
  tagName: string;
  /** Whether the sender's role is above the room's default level (or a creator's). */
  ranked?: boolean;
};

const NO_POWER_LEVELS: IPowerLevels = {};

/**
 * How a room shows the names of those who write in it: in the color of
 * their power tag, made readable on the theme, with the tag's icon beside
 * them. With `ownColors` (the legacy setting, and direct chats) every user
 * gets a color of their own instead, from their user ID.
 */
export const useSenderLook = (
  roomId: string,
  details: RoomDetails | undefined,
  ownColors: boolean
): ((userId: string) => SenderLook) => {
  const powerLevels = (details?.powerLevels as IPowerLevels | undefined) ?? NO_POWER_LEVELS;
  const creators = usePrivilegedCreators(details);
  const getTag = useGetPowerTag(roomId, creators, powerLevels);
  const themeKind = useTheme().kind;
  const mediaUrl = useMediaUrl();

  return useMemo(() => {
    const readable = new Map<string, string>();
    const colorOf = (color: string) => {
      let found = readable.get(color);
      if (found === undefined) {
        found = accessibleColor(themeKind, color);
        readable.set(color, found);
      }
      return found;
    };
    return (userId: string): SenderLook => {
      const tag = getTag(userId);
      let color: string | undefined;
      if (ownColors) color = colorMXID(userId);
      else if (tag.color) color = colorOf(tag.color);
      return {
        color,
        tagIcon: tag.icon ? powerTagIconSrc(mediaUrl, tag.icon) : undefined,
        tagName: tag.name,
        ranked:
          creators.has(userId) ||
          readPowerLevel.user(powerLevels, userId) > readPowerLevel.user(powerLevels, undefined),
      };
    };
  }, [getTag, ownColors, themeKind, mediaUrl, creators, powerLevels]);
};
