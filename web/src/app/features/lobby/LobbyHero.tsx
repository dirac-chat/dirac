import React from 'react';
import { Avatar, Text } from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useSpaceId } from '../../hooks/useSpaceRooms';
import { useRoomSummary } from '../../hooks/useRooms';
import { RoomAvatar } from '../../components/room-avatar';
import { nameInitials } from '../../utils/common';
import { UseStateProvider } from '../../components/UseStateProvider';
import { RoomTopicViewer } from '../../components/room-topic-viewer';
import * as css from './LobbyHero.css';
import { PageHero } from '../../components/page';
import { onEnterOrSpace, stopPropagation } from '../../utils/keyboard';

export function LobbyHero() {
  const spaceId = useSpaceId();
  const space = useRoomSummary(spaceId);

  const name = space?.name || spaceId;
  const topic = space?.topic;
  const avatarUrl = space?.avatarUrl;

  return (
    <PageHero
      icon={
        <Avatar size="500">
          <RoomAvatar
            roomId={spaceId}
            src={avatarUrl}
            alt={name}
            renderFallback={() => <Text size="H4">{nameInitials(name)}</Text>}
          />
        </Avatar>
      }
      title={name}
      subTitle={
        topic && (
          <UseStateProvider key={spaceId} initial={false}>
            {(viewTopic, setViewTopic) => (
              <>
                <DrawerOrModal
                  open={viewTopic}
                  desktopContent
                  scope="space-topic"
                  requestClose={() => setViewTopic(false)}
                  focusTrapOptions={{
                    initialFocus: false,
                    clickOutsideDeactivates: true,
                    onDeactivate: () => setViewTopic(false),
                    escapeDeactivates: stopPropagation,
                  }}
                >
                  <RoomTopicViewer
                    name={name}
                    topic={topic}
                    requestClose={() => setViewTopic(false)}
                  />
                </DrawerOrModal>
                <Text
                  as="span"
                  onClick={() => setViewTopic(true)}
                  onKeyDown={onEnterOrSpace(() => setViewTopic(true))}
                  tabIndex={0}
                  className={css.LobbyHeroTopic}
                  size="Inherit"
                  priority="300"
                >
                  {topic}
                </Text>
              </>
            )}
          </UseStateProvider>
        )
      }
    />
  );
}
