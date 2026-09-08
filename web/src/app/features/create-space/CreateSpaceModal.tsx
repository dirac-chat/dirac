import React from 'react';
import { Box, config, Header, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { DrawerOrModal } from '../../components/drawer/DrawerOrModal';
import { useAllJoinedRoomsSet, useGetRoom } from '../../hooks/useGetRoom';
import { SpaceProvider } from '../../hooks/useSpace';
import { CreateSpaceForm } from './CreateSpace';
import {
  useCloseCreateSpaceModal,
  useCreateSpaceModalState,
} from '../../state/hooks/createSpaceModal';
import { CreateSpaceModalState } from '../../state/createSpaceModal';
import { stopPropagation } from '../../utils/keyboard';

type CreateSpaceModalProps = {
  state: CreateSpaceModalState;
};
function CreateSpaceModal({ state }: CreateSpaceModalProps) {
  const { spaceId } = state;
  const closeDialog = useCloseCreateSpaceModal();

  const allJoinedRooms = useAllJoinedRoomsSet();
  const getRoom = useGetRoom(allJoinedRooms);
  const space = spaceId ? getRoom(spaceId) : undefined;

  return (
    <SpaceProvider value={space ?? null}>
      <DrawerOrModal
        open
        mobilePresentation="fullscreen"
        modalFlexHeight
        scope="create-space"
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
              borderBottomWidth: config.borderWidth.B300,
            }}
          >
            <Box grow="Yes">
              <Text size="H4">New Space</Text>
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
              <CreateSpaceForm space={space} onCreate={closeDialog} />
            </Box>
          </Scroll>
        </Box>
      </DrawerOrModal>
    </SpaceProvider>
  );
}

export function CreateSpaceModalRenderer() {
  const state = useCreateSpaceModalState();

  if (!state) return null;
  return <CreateSpaceModal state={state} />;
}
