import React from 'react';
import { Box, IconButton, Text, Icon, Icons, Scroll, Chip } from 'folds';
import { PackAddress } from '../../plugins/custom-emoji';
import { Page, PageHeader, PageContent } from '../page';
import { useRoomSummary } from '../../hooks/useRooms';
import { RoomImagePack } from './RoomImagePack';
import { UserImagePack } from './UserImagePack';

type ImagePackViewProps = {
  address: PackAddress | undefined;
  requestClose: () => void;
};
export function ImagePackView({ address, requestClose }: ImagePackViewProps) {
  const room = useRoomSummary(address?.roomId ?? '');
  let content = <UserImagePack onDeleted={requestClose} />;
  if (address) {
    content = room ? (
      <RoomImagePack
        key={`${address.roomId}/${address.stateKey}`}
        roomId={room.roomId}
        roomName={room.name}
        stateKey={address.stateKey}
        onDeleted={requestClose}
      />
    ) : (
      <Text role="status">
        This pack&apos;s room is unavailable. Return to Emojis &amp; Stickers to select another
        pack.
      </Text>
    );
  }

  return (
    <Page>
      <PageHeader outlined={false} balance>
        <Box alignItems="Center" grow="Yes" gap="200">
          <Box alignItems="Inherit" grow="Yes" gap="200">
            <Chip
              size="500"
              radii="Pill"
              onClick={requestClose}
              before={<Icon size="100" src={Icons.ArrowLeft} />}
            >
              <Text size="T300">Emojis & Stickers</Text>
            </Chip>
          </Box>
          <Box shrink="No">
            <IconButton onClick={requestClose} variant="Surface" aria-label="Close">
              <Icon src={Icons.Cross} />
            </IconButton>
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent>{content}</PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
