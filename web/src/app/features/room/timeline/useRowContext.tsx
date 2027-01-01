import React, { useMemo } from 'react';
import { useAccount } from '../../../../backend/hooks';
import type { RoomDetails, RoomSummary, UserRef } from '../../../../backend/protocol.gen';
import { EventPreviewList } from '../../../components/message';
import { useMadeFor } from '../../../hooks/useMadeFor';
import {
  nameWithId,
  senderNameOf,
  senderNameShared,
  useMemberLookup,
} from '../../../hooks/useMembers';
import { getPowerLevelTag } from '../../../hooks/usePowerLevelTags';
import { usePowerTags, useSenderLook } from '../../../hooks/usePowerTags';
import { OwnPermissions, levelsOf, mayDeleteOthers } from '../../../hooks/useRoomDetails';
import { useRooms } from '../../../hooks/useRooms';
import { useLinkPreviews } from '../../../state/hooks/encUrlPreview';
import { useRoomMediaAutoLoad } from '../../../state/hooks/hiddenMedia';
import { useSetting } from '../../../state/preferences';
import { makeStateEventParser } from '../stateEventParser';
import { useMessageParsing } from '../useMessageParsing';
import type { TimelineRowContext } from './rowContext';
import type { TimelineParams } from './shared';

/** The largest a picture is shown in the timeline, in px. */
const PICTURE = { width: 300, height: 400 };
/** More pixels than this for one of them are not seen in a picture so small. */
const MOST_RATIO = 2;

/** The copy of a picture that fits the timeline on the screen as it is now. */
const smallCopy = (): TimelineRowContext['thumbnailPreference'] => {
  const ratio = Math.min(window.devicePixelRatio || 1, MOST_RATIO);
  return {
    width: Math.round(PICTURE.width * ratio),
    height: Math.round(PICTURE.height * ratio),
    resizeMethod: 'scale',
  };
};

/** What people are called in a room, for what does not follow each of them by itself. */
export const useNamesIn = (roomId: string) => {
  const memberOf = useMemberLookup(roomId);
  return useMemo(() => {
    const nameOf = (userId: string, profile?: UserRef) =>
      senderNameOf(memberOf(userId), profile, userId);
    const nameShared = (userId: string, profile?: boolean) =>
      senderNameShared(memberOf(userId), profile);
    const sayName = (userId: string, profile?: UserRef) =>
      nameWithId(nameOf(userId, profile), userId, nameShared(userId));
    return { memberOf, nameOf, nameShared, sayName };
  }, [memberOf]);
};

/** The details, the same object for as long as they give everybody the same power. */
const useDetailsByPower = (details: RoomDetails): RoomDetails => {
  const power = useMemo(() => {
    const { version, creators, powerLevels, powerLevelsUnread } = details;
    return JSON.stringify([version, creators, powerLevels, powerLevelsUnread]);
  }, [details]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => details, [power]);
};

/** The pinned messages, the same set for as long as they are the same ones. */
export const usePinned = ({ pinnedEventIds }: RoomDetails): ReadonlySet<string> => {
  const ids = JSON.stringify(pinnedEventIds);
  return useMemo(() => new Set<string>(JSON.parse(ids)), [ids]);
};

/** What the rows call, as they are pressed. */
export type RowPresses = Pick<
  TimelineRowContext,
  | 'onUserClick'
  | 'onUsernameClick'
  | 'onReply'
  | 'onReactionToggle'
  | 'onEdit'
  | 'mayEditTakeFocus'
  | 'onPinToggle'
  | 'onOpenReply'
  | 'onToggleHiddenContent'
  | 'onImageViewerRequest'
>;

type RowContextOptions = {
  room: RoomSummary;
  details: RoomDetails;
  permissions: OwnPermissions;
  direct: boolean;
  params: TimelineParams;
  names: ReturnType<typeof useNamesIn>;
  pinned: ReadonlySet<string>;
  offersReply: boolean;
  /** Absent in a thread. */
  onOpenThread: TimelineRowContext['onOpenThread'];
  /** The same object for good: no row is drawn with any of them. */
  presses: RowPresses;
};

/**
 * What every row is told. It is the same object until something in it changes,
 * however often the room, its details or its members are told again: each row
 * is drawn again for another one.
 */
export const useRowContext = (options: RowContextOptions): TimelineRowContext => {
  const { room, details, permissions, direct, params, names, pinned, offersReply } = options;
  const { onOpenThread, presses } = options;
  const { roomId, focus, showHidden } = params;
  const { memberOf, nameOf, nameShared, sayName } = names;
  const account = useAccount();

  const [messageLayout] = useSetting('messageLayout');
  const [messageSpacing] = useSetting('messageSpacing');
  const [hour24Clock] = useSetting('clock24');
  const [dateFormatString] = useSetting('dateFormat');
  const [showDeveloperTools] = useSetting('developerTools');
  const [activity] = useSetting('activity');
  const [pictureRows] = useSetting('pictureRows');
  const [pictureThumbnails] = useSetting('pictureThumbnails');
  const mediaAutoLoad = useRoomMediaAutoLoad(roomId);
  const showUrlPreview = useLinkPreviews(room);

  const canRedact = mayDeleteOthers(permissions);
  const canDeleteOwn = permissions.event('m.room.redaction');
  const canSendReaction = permissions.event('m.reaction');
  const canPinEvent = permissions.stateEvent('m.room.pinned_events');

  const byPower = useDetailsByPower(details);
  const senderLook = useSenderLook(roomId, byPower, direct);
  const powerTags = usePowerTags(roomId, levelsOf(byPower));
  const { linkifyOpts, htmlReactParserOptions } = useMessageParsing(roomId, memberOf);

  const rooms = useRooms();
  const { onOpenReply } = presses;
  const parseState = useMemo(
    () =>
      makeStateEventParser({
        memberName: (userId) => sayName(userId),
        roomName: (named) => rooms.get(named)?.name,
        powerName: (power) => getPowerLevelTag(powerTags, power).name,
        renderEvents: (eventIds) => (
          <EventPreviewList roomId={roomId} eventIds={eventIds} onClick={onOpenReply} />
        ),
      }),
    [sayName, rooms, powerTags, roomId, onOpenReply]
  );

  // Of one size as long as the timeline is open: with another, every picture
  // in it would be fetched again as the page is zoomed.
  const [thumbnailPreference] = useMadeFor(`${pictureThumbnails}`, () =>
    pictureThumbnails ? smallCopy() : undefined
  );

  return useMemo(
    (): TimelineRowContext => ({
      account,
      roomId,
      focus,
      showHidden,
      messageLayout,
      messageSpacing,
      hour24Clock,
      dateFormatString,
      showDeveloperTools,
      hideActivity: !activity,
      wrapImageGroups: pictureRows === 'wrapped',
      thumbnailPreference,
      mediaAutoLoad,
      showUrlPreview,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      offersReply,
      senderLook,
      nameOf,
      nameShared,
      sayName,
      parseState,
      linkifyOpts,
      htmlReactParserOptions,
      onOpenThread,
      ...presses,
    }),
    [
      account,
      roomId,
      focus,
      showHidden,
      messageLayout,
      messageSpacing,
      hour24Clock,
      dateFormatString,
      showDeveloperTools,
      activity,
      pictureRows,
      thumbnailPreference,
      mediaAutoLoad,
      showUrlPreview,
      canRedact,
      canDeleteOwn,
      canSendReaction,
      canPinEvent,
      pinned,
      offersReply,
      senderLook,
      nameOf,
      nameShared,
      sayName,
      parseState,
      linkifyOpts,
      htmlReactParserOptions,
      onOpenThread,
      presses,
    ]
  );
};
