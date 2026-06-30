/* eslint-disable no-continue */
import {
  MatrixEvent,
  Room,
  RoomEvent,
  RoomEventHandlerMap,
  Thread,
  ThreadEvent,
} from 'matrix-js-sdk';
import { useEffect, useState } from 'react';
import { settingsAtom } from '../state/settings';
import { useSetting } from '../state/hooks/settings';
import { MessageEvent, StateEvent, StablePollStart, StablePollEnd } from '../../types/matrix/room';
import { isMembershipChanged, isHiddenRelation } from '../utils/room';

export const useRoomLatestRenderedEvent = (room: Room, thread?: Thread | null) => {
  const [hideMembershipEvents] = useSetting(settingsAtom, 'hideMembershipEvents');
  const [hideNickAvatarEvents] = useSetting(settingsAtom, 'hideNickAvatarEvents');
  const [showHiddenEvents] = useSetting(settingsAtom, 'showHiddenEvents');
  const [latestEvent, setLatestEvent] = useState<MatrixEvent>();

  useEffect(() => {
    const getLatestEvent = (): MatrixEvent | undefined => {
      const liveEvents = thread
        ? thread.liveTimeline.getEvents()
        : room.getLiveTimeline().getEvents();
      for (let i = liveEvents.length - 1; i >= 0; i -= 1) {
        const evt = liveEvents[i];

        if (!evt) continue;
        if (isHiddenRelation(evt)) continue;
        if (evt.getType() === StateEvent.RoomMember) {
          const membershipChanged = isMembershipChanged(evt);
          if (membershipChanged && hideMembershipEvents) continue;
          if (!membershipChanged && hideNickAvatarEvents) continue;
          return evt;
        }

        if (
          evt.getType() === MessageEvent.RoomMessage ||
          evt.getType() === MessageEvent.RoomMessageEncrypted ||
          evt.getType() === MessageEvent.Sticker ||
          evt.getType() === MessageEvent.PollStart ||
          evt.getType() === StablePollStart ||
          evt.getType() === MessageEvent.PollEnd ||
          evt.getType() === StablePollEnd ||
          evt.getType() === StateEvent.RoomName ||
          evt.getType() === StateEvent.RoomTopic ||
          evt.getType() === StateEvent.RoomAvatar
        ) {
          return evt;
        }

        if (showHiddenEvents) return evt;
      }
      return undefined;
    };

    const handleTimelineEvent: RoomEventHandlerMap[RoomEvent.Timeline] = () => {
      setLatestEvent(getLatestEvent());
    };
    const handleThreadUpdate = () => {
      setLatestEvent(getLatestEvent());
    };

    setLatestEvent(getLatestEvent());

    room.on(RoomEvent.Timeline, handleTimelineEvent);
    if (thread) {
      thread.on(RoomEvent.Timeline, handleTimelineEvent);
      thread.on(RoomEvent.TimelineReset, handleThreadUpdate);
      thread.on(ThreadEvent.Update, handleThreadUpdate);
      thread.on(ThreadEvent.NewReply, handleThreadUpdate);
      thread.on(ThreadEvent.Delete, handleThreadUpdate);
    }

    return () => {
      room.removeListener(RoomEvent.Timeline, handleTimelineEvent);
      if (thread) {
        thread.removeListener(RoomEvent.Timeline, handleTimelineEvent);
        thread.removeListener(RoomEvent.TimelineReset, handleThreadUpdate);
        thread.removeListener(ThreadEvent.Update, handleThreadUpdate);
        thread.removeListener(ThreadEvent.NewReply, handleThreadUpdate);
        thread.removeListener(ThreadEvent.Delete, handleThreadUpdate);
      }
    };
  }, [room, thread, hideMembershipEvents, hideNickAvatarEvents, showHiddenEvents]);

  return latestEvent;
};
