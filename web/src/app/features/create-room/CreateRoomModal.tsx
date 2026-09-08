import React from 'react';
import { Box, config, Header, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useAllJoinedRoomsSet, useGetRoom } from '../../hooks/useGetRoom';
import { SpaceProvider } from '../../hooks/useSpace';
import { CreateRoomForm } from './CreateRoom';
import {
  useCloseCreateRoomModal,
  useCreateRoomModalState,
} from '../../state/hooks/createRoomModal';
import { CreateRoomModalState } from '../../state/createRoomModal';
import { stopPropagation } from '../../utils/keyboard';
import { CreateRoomType } from '../../components/create-room/types';

type CreateRoomModalProps = {
  state: CreateRoomModalState;
};
function CreateRoomModal({ state }: CreateRoomModalProps) {
  const { spaceId, type } = state;
  const closeDialog = useCloseCreateRoomModal();

  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);
  const space = spaceId ? getRoom(spaceId) : undefined;

  return (
    <SpaceProvider value={space ?? null}>
      <DrawerOrModal
        open
        mobilePresentation="fullscreen"
        modalFlexHeight
        scope="create-room"
        requestClose={closeDialog}
        focusTrapOptions={{
          initialFocus: false,
          clickOutsideDeactivates: true,
          onDeactivate: closeDialog,
          escapeDeactivates: stopPropagation,
        }}
      >
        <Box grow="Yes" direction="Column">
          <Header
            size="500"
            style={{
              padding: config.space.S200,
              paddingLeft: config.space.S400,
            }}
          >
            <Box grow="Yes">
              <Text size="H4">
                {type === CreateRoomType.VoiceRoom ? 'New Voice Room' : 'New Chat Room'}
              </Text>
            </Box>
            <Box shrink="No">
              <IconButton size="300" radii="300" onClick={closeDialog}>
                <Icon src={Icons.Cross} />
              </IconButton>
            </Box>
          </Header>
          <Scroll size="300" hideTrack>
            <Box
              style={{
                padding: config.space.S400,
                paddingRight: config.space.S200,
              }}
              direction="Column"
              gap="500"
            >
              <CreateRoomForm space={space} onCreate={closeDialog} defaultType={type} />
            </Box>
          </Scroll>
        </Box>
      </DrawerOrModal>
    </SpaceProvider>
  );
}

export function CreateRoomModalRenderer() {
  const state = useCreateRoomModalState();

  if (!state) return null;
  return <CreateRoomModal state={state} />;
}
