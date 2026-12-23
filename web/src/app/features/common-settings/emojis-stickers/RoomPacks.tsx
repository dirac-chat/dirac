import React, { FormEventHandler, useCallback, useMemo, useRef, useState, useId } from 'react';
import {
  Box,
  Text,
  Button,
  Icon,
  Icons,
  Avatar,
  AvatarFallback,
  toRem,
  config,
  Input,
  Spinner,
  color,
  Menu,
} from 'folds';
import { PackMedia } from '../../../components/PackMedia';
import { SequenceCard } from '../../../components/sequence-card';
import {
  ImagePack,
  ImageUsage,
  PackAddress,
  packAddressEqual,
  PackContent,
} from '../../../plugins/custom-emoji';
import { useRoomPacks } from '../../../hooks/usePacks';
import { usePackClient } from '../../../hooks/usePackClient';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useSettingsPermissions, useSettingsRoom } from '../settingsRoom';
import { LineClamp2 } from '../../../styles/Text.css';
import { SettingTile } from '../../../components/setting-tile';
import { SequenceCardStyle } from '../styles.css';
import { mxcUrlToHttp } from '../../../utils/matrix';
import { useMediaAuthentication } from '../../../hooks/useMediaAuthentication';
import { StateEvent } from '../../../../types/matrix/room';
import { suffixRename } from '../../../utils/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAlive } from '../../../hooks/useAlive';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { deleteRoomPack } from '../../../plugins/custom-emoji/managePack';

type CreatePackTileProps = {
  packs: ImagePack[];
  roomId: string;
};
function CreatePackTile({ packs, roomId }: CreatePackTileProps) {
  const id = useId();
  const mx = usePackClient();
  const alive = useAlive();

  const [addState, addPack] = useAsyncCallback<void, Error, [string, string]>(
    useCallback(
      async (stateKey, name) => {
        const content: PackContent = {
          pack: {
            display_name: name,
          },
        };
        await mx.sendStateEvent(roomId, StateEvent.PoniesRoomEmotes, content, stateKey);
      },
      [mx, roomId]
    )
  );

  const creating = addState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (creating) return;

    const target = evt.target as HTMLFormElement | undefined;
    const nameInput = target?.nameInput as HTMLInputElement | undefined;
    if (!nameInput) return;
    const name = nameInput?.value.trim();
    if (!name) return;

    let packKey = name.replace(/\s/g, '-');

    const hasPack = (k: string): boolean => !!packs.find((pack) => pack.address?.stateKey === k);
    if (hasPack(packKey)) {
      packKey = suffixRename(packKey, hasPack);
    }

    addPack(packKey, name)
      .then(() => {
        if (alive()) {
          nameInput.value = '';
        }
      })
      .catch(() => undefined);
  };

  return (
    <SequenceCard
      className={SequenceCardStyle}
      variant="SurfaceVariant"
      direction="Column"
      gap="400"
    >
      <SettingTile
        title="New Pack"
        description="Add your own emoji and sticker pack to use in room."
      >
        <Box
          style={{ marginTop: config.space.S200 }}
          as="form"
          onSubmit={handleSubmit}
          gap="200"
          alignItems="End"
        >
          <Box direction="Column" gap="100" grow="Yes">
            <Text id={`${id}name`} size="L400">
              Name
            </Text>
            <Input
              aria-labelledby={`${id}name`}
              name="nameInput"
              required
              size="400"
              variant="Secondary"
              radii="300"
              readOnly={creating}
            />
            {addState.status === AsyncStatus.Error && (
              <Text style={{ color: color.Critical.Main }} size="T300">
                {addState.error.message}
              </Text>
            )}
          </Box>
          <Button
            variant="Success"
            radii="300"
            type="submit"
            disabled={creating}
            before={creating && <Spinner size="200" variant="Success" fill="Solid" />}
          >
            <Text size="B400">Create</Text>
          </Button>
        </Box>
      </SettingTile>
    </SequenceCard>
  );
}

type RoomPacksProps = {
  onViewPack: (imagePack: ImagePack) => void;
};
export function RoomPacks({ onViewPack }: RoomPacksProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const mx = usePackClient();
  const media = useMediaClient();
  const useAuthentication = useMediaAuthentication();
  const room = useSettingsRoom();
  const alive = useAlive();

  const permissions = useSettingsPermissions();
  const canEdit = permissions.stateEvent(StateEvent.PoniesRoomEmotes, mx.getSafeUserId());
  const permissionRef = useRef(canEdit);
  permissionRef.current = canEdit;
  const running = useRef(false);

  const unfilteredPacks = useRoomPacks(room.roomId);
  const packs = useMemo(() => unfilteredPacks.filter((pack) => !pack.deleted), [unfilteredPacks]);

  const [removedPacks, setRemovedPacks] = useState<ImagePack[]>([]);
  const [completed, setCompleted] = useState(0);
  const hasChanges = removedPacks.length > 0;

  const [applyState, applyChanges] = useAsyncCallback(
    useCallback(async () => {
      for (let i = 0; i < removedPacks.length; i += 1) {
        const pack = removedPacks[i];
        if (!pack.address)
          throw new Error('This pack has no room address. Cancel and reselect it.');
        // eslint-disable-next-line no-await-in-loop
        await deleteRoomPack(mx, pack.address, pack.content, () => permissionRef.current);
        if (alive()) {
          setRemovedPacks((pending) =>
            pending.filter((p) => !packAddressEqual(p.address, pack.address))
          );
          setCompleted((count) => count + 1);
        }
      }
    }, [mx, removedPacks, alive])
  );
  const applyingChanges = applyState.status === AsyncStatus.Loading;

  const handleRemove = (pack: ImagePack) => {
    if (running.current) return;
    if (removedPacks.length === 0) setCompleted(0);
    setRemovedPacks((packsToRemove) =>
      packsToRemove.some((p) => packAddressEqual(p.address, pack.address))
        ? packsToRemove
        : [...packsToRemove, pack]
    );
  };

  const handleUndoRemove = (address: PackAddress) => {
    if (running.current) return;
    setRemovedPacks((packsToRemove) =>
      packsToRemove.filter((pack) => !packAddressEqual(pack.address, address))
    );
  };

  const handleCancelChanges = () => {
    setRemovedPacks([]);
    setCompleted(0);
  };

  const handleApplyChanges = () => {
    if (running.current || !permissionRef.current) return;
    running.current = true;
    applyChanges()
      .catch(() => undefined)
      .finally(() => {
        running.current = false;
      });
  };

  const renderPack = (pack: ImagePack) => {
    const avatarMxc = pack.getAvatarUrl(ImageUsage.Emoticon);
    const avatarUrl = avatarMxc ? mxcUrlToHttp(media, avatarMxc, useAuthentication) : undefined;
    const { address } = pack;
    if (!address) return null;
    const removed = !!removedPacks.find((p) => packAddressEqual(p.address, address));
    const removeButton =
      canEdit &&
      (removed ? (
        <Button
          size="300"
          radii="Pill"
          variant="Critical"
          onClick={() => handleUndoRemove(address)}
          disabled={applyingChanges}
        >
          <Text size="B300">Undo</Text>
        </Button>
      ) : (
        <Button
          size="300"
          radii="Pill"
          variant="Secondary"
          onClick={() => handleRemove(pack)}
          disabled={applyingChanges}
        >
          <Text size="B300">Delete…</Text>
        </Button>
      ));
    const packAvatar = (
      <Avatar size="300" radii="300">
        {avatarUrl ? (
          <PackMedia
            mxc={avatarMxc!}
            persist
            size={32}
            alt={pack.meta.name ?? 'Pack'}
            style={{ width: '100%', height: '100%', objectFit: 'contain' }}
          />
        ) : (
          <AvatarFallback>
            <Icon size="400" src={Icons.Sticker} filled />
          </AvatarFallback>
        )}
      </Avatar>
    );
    const viewButton = !removed && (
      <Button
        variant="Secondary"
        fill="Soft"
        size="300"
        radii="300"
        outlined
        onClick={() => onViewPack(pack)}
      >
        <Text size="B300">View</Text>
      </Button>
    );

    return (
      <SequenceCard
        key={pack.id}
        className={SequenceCardStyle}
        variant={removed ? 'Critical' : 'SurfaceVariant'}
        direction="Column"
        gap="400"
      >
        <SettingTile
          title={
            <span style={{ textDecoration: removed ? 'line-through' : undefined }}>
              {pack.meta.name ?? 'Unknown'}
            </span>
          }
          description={<span className={LineClamp2}>{pack.meta.attribution}</span>}
          before={
            <Box alignItems="Center" gap="300">
              {!phone && removeButton}
              {packAvatar}
            </Box>
          }
          after={
            // On a phone Delete goes below the name, beside View, so the
            // name keeps the width.
            phone
              ? (removeButton || viewButton) && (
                  <Box alignItems="Center" gap="200" wrap="Wrap">
                    {removeButton}
                    {viewButton}
                  </Box>
                )
              : viewButton
          }
        />
      </SequenceCard>
    );
  };

  return (
    <>
      <Box direction="Column" gap="100">
        <Text size="L400">Packs</Text>
        {canEdit && !applyingChanges && (
          <CreatePackTile roomId={room.roomId} packs={unfilteredPacks} />
        )}
        {packs.map(renderPack)}
        {packs.length === 0 && (
          <SequenceCard
            className={SequenceCardStyle}
            variant="SurfaceVariant"
            direction="Column"
            gap="400"
          >
            <Box
              justifyContent="Center"
              direction="Column"
              gap="200"
              style={{
                padding: `${config.space.S700} ${config.space.S400}`,
                maxWidth: toRem(300),
                margin: 'auto',
              }}
            >
              <Text size="H5" align="Center">
                No Packs
              </Text>
              <Text size="T200" align="Center">
                There are no emoji or sticker packs to display at the moment.
              </Text>
            </Box>
          </SequenceCard>
        )}
      </Box>

      {hasChanges && (
        <Menu
          style={{
            position: 'sticky',
            padding: config.space.S200,
            paddingLeft: config.space.S400,
            bottom: config.space.S400,
            left: config.space.S400,
            right: 0,
            zIndex: 1,
          }}
          variant="Critical"
        >
          <Box alignItems="Center" gap="400" wrap="Wrap">
            <Box grow="Yes" direction="Column">
              {applyState.status === AsyncStatus.Error ? (
                <Text size="T200">
                  <b>
                    {applyState.error instanceof Error
                      ? applyState.error.message
                      : 'Failed to remove packs. Please try again.'}
                  </b>
                </Text>
              ) : (
                <Text size="T200">
                  <b>Delete selected packs? ({removedPacks.length} remaining)</b>
                </Text>
              )}
              <Text size="T200">
                {completed} deleted. Selected:{' '}
                {removedPacks.map((p) => p.meta.name ?? 'Unnamed pack').join(', ')}.
              </Text>
              <Text size="T200">
                This affects everyone using these packs. Previously sent messages, recent emoji
                shortcuts, and uploaded files will remain.
              </Text>
              {!canEdit && (
                <Text role="alert" size="T200">
                  You no longer have permission to delete packs.
                </Text>
              )}
            </Box>
            <Box shrink="No" gap="200">
              <Button
                size="300"
                variant="Critical"
                fill="None"
                radii="300"
                disabled={applyingChanges}
                onClick={handleCancelChanges}
              >
                <Text size="B300">Cancel</Text>
              </Button>
              <Button
                size="300"
                variant="Critical"
                radii="300"
                disabled={applyingChanges || !canEdit}
                before={applyingChanges && <Spinner variant="Critical" fill="Solid" size="100" />}
                onClick={handleApplyChanges}
              >
                <Text size="B300">Delete packs</Text>
              </Button>
            </Box>
          </Box>
        </Menu>
      )}
    </>
  );
}
