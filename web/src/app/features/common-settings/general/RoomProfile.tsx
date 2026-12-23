import {
  Avatar,
  Box,
  Button,
  Chip,
  color,
  Icon,
  Icons,
  Input,
  Spinner,
  Text,
  TextArea,
} from 'folds';
import React, { FormEventHandler, useCallback, useState, useId } from 'react';
import Linkify from 'linkify-react';
import classNames from 'classnames';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../../room-settings/styles.css';
import { BreakWord, LineClamp3 } from '../../../styles/Text.css';
import { LINKIFY_OPTS } from '../../../plugins/react-custom-html-parser';
import { RoomAvatar, RoomIcon } from '../../../components/room-avatar';
import { useAccount } from '../../../../backend/hooks';
import { useSendRoomState, useSettingsRoom } from '../settingsRoom';
import { StateEvent } from '../../../../types/matrix/room';
import { useFilePicker } from '../../../hooks/useFilePicker';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import {
  AvatarUpload,
  AvatarUploadItem,
  AvatarOptimizationSwitch,
} from '../../../components/avatar/AvatarUpload';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useAlive } from '../../../hooks/useAlive';
import { RoomPermissionsAPI } from '../../../hooks/useRoomPermissions';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';

type RoomProfileEditProps = {
  canEditAvatar: boolean;
  canEditName: boolean;
  canEditTopic: boolean;
  avatar?: string;
  name: string;
  topic: string;
  onClose: () => void;
};
export function RoomProfileEdit({
  canEditAvatar,
  canEditName,
  canEditTopic,
  avatar,
  name,
  topic,
  onClose,
}: RoomProfileEditProps) {
  const id = useId();
  const { roomId, summary } = useSettingsRoom();
  const sendState = useSendRoomState();
  const alive = useAlive();
  const [roomAvatar, setRoomAvatar] = useState(avatar);

  const avatarUrl = roomAvatar;

  const [item, setItem] = useState<AvatarUploadItem>();
  const [label, setLabel] = useState<string>();
  const [optimize] = useSetting(settingsAtom, 'optimizeAvatars');
  const uploadingAvatar = !!item;
  const pickFile = useFilePicker((file) => {
    setLabel(undefined);
    setItem({ id: crypto.randomUUID(), file, optimize });
  }, false);
  const handleRemoveUpload = useCallback(() => setItem(undefined), []);
  const handleUploaded = useCallback((mxc: string, result: string) => {
    setRoomAvatar(mxc);
    setItem(undefined);
    setLabel(result);
  }, []);

  const [submitState, submit] = useAsyncCallback(
    useCallback(
      async (roomAvatarMxc?: string | null, roomName?: string, roomTopic?: string) => {
        if (roomAvatarMxc !== undefined) {
          await sendState(StateEvent.RoomAvatar, { url: roomAvatarMxc });
        }
        if (roomName !== undefined) {
          await sendState(StateEvent.RoomName, { name: roomName });
        }
        if (roomTopic !== undefined) {
          await sendState(StateEvent.RoomTopic, { topic: roomTopic });
        }
      },
      [sendState]
    )
  );
  const submitting = submitState.status === AsyncStatus.Loading;

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (uploadingAvatar) return;

    const target = evt.target as HTMLFormElement | undefined;
    const nameInput = target?.nameInput as HTMLInputElement | undefined;
    const topicTextArea = target?.topicTextArea as HTMLTextAreaElement | undefined;
    if (!nameInput || !topicTextArea) return;

    const roomName = nameInput.value.trim();
    const roomTopic = topicTextArea.value.trim();

    if (roomAvatar === avatar && roomName === name && roomTopic === topic) {
      return;
    }

    submit(
      roomAvatar === avatar ? undefined : roomAvatar || null,
      roomName === name ? undefined : roomName,
      roomTopic === topic ? undefined : roomTopic
    )
      .then(() => {
        if (alive()) {
          onClose();
        }
      })
      .catch(() => undefined);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} direction="Column" gap="400">
      <Box gap="400">
        <Box grow="Yes" direction="Column" gap="100">
          <Text size="L400">Avatar</Text>
          {item ? (
            <Box gap="200" direction="Column">
              <AvatarUpload
                key={item.id}
                item={item}
                onRemove={handleRemoveUpload}
                onComplete={handleUploaded}
              />
            </Box>
          ) : (
            <Box gap="200">
              <Button
                type="button"
                size="300"
                variant="Secondary"
                fill="Soft"
                radii="300"
                disabled={!canEditAvatar || submitting}
                onClick={() => pickFile('image/*')}
              >
                <Text size="B300">Upload</Text>
              </Button>
              {!roomAvatar && avatar && (
                <Button
                  type="button"
                  size="300"
                  variant="Success"
                  fill="None"
                  radii="300"
                  disabled={!canEditAvatar || submitting}
                  onClick={() => setRoomAvatar(avatar)}
                >
                  <Text size="B300">Reset</Text>
                </Button>
              )}
              {roomAvatar && (
                <Button
                  type="button"
                  size="300"
                  variant="Critical"
                  fill="None"
                  radii="300"
                  disabled={!canEditAvatar || submitting}
                  onClick={() => setRoomAvatar(undefined)}
                >
                  <Text size="B300">Remove</Text>
                </Button>
              )}
            </Box>
          )}
        </Box>
        <Box shrink="No">
          <Avatar size="500" radii="300">
            <RoomAvatar
              roomId={roomId}
              src={avatarUrl}
              alt={name}
              renderFallback={() => (
                <RoomIcon
                  size="400"
                  joinRule={summary.joinRule ?? 'invite'}
                  roomType={summary.roomType}
                  filled
                />
              )}
            />
          </Avatar>
        </Box>
      </Box>
      {label && (
        <Text size="T200" role="status">
          {label}
        </Text>
      )}
      {canEditAvatar && <AvatarOptimizationSwitch />}
      <Box direction="Inherit" gap="100">
        <Text id={`${id}name`} size="L400">
          Name
        </Text>
        <Input
          aria-labelledby={`${id}name`}
          name="nameInput"
          defaultValue={name}
          variant="Secondary"
          radii="300"
          readOnly={!canEditName || submitting}
        />
      </Box>
      <Box direction="Inherit" gap="100">
        <Text id={`${id}topic`} size="L400">
          Topic
        </Text>
        <TextArea
          aria-labelledby={`${id}topic`}
          name="topicTextArea"
          defaultValue={topic}
          variant="Secondary"
          radii="300"
          readOnly={!canEditTopic || submitting}
        />
      </Box>
      {submitState.status === AsyncStatus.Error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {(submitState.error as Error).message}
        </Text>
      )}
      <Box gap="300">
        <Button
          type="submit"
          variant="Success"
          size="300"
          radii="300"
          disabled={uploadingAvatar || submitting}
          before={submitting && <Spinner size="100" variant="Success" fill="Solid" />}
        >
          <Text size="B300">Save</Text>
        </Button>
        <Button
          type="reset"
          onClick={onClose}
          variant="Secondary"
          fill="Soft"
          size="300"
          radii="300"
        >
          <Text size="B300">Cancel</Text>
        </Button>
      </Box>
    </Box>
  );
}

type RoomProfileProps = {
  permissions: RoomPermissionsAPI;
};
export function RoomProfile({ permissions }: RoomProfileProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const userId = useAccount();
  const { roomId, summary } = useSettingsRoom();

  const avatar = summary.avatarUrl;
  const { name } = summary;
  const topic = summary.topic ?? '';

  const canEditAvatar = permissions.stateEvent(StateEvent.RoomAvatar, userId);
  const canEditName = permissions.stateEvent(StateEvent.RoomName, userId);
  const canEditTopic = permissions.stateEvent(StateEvent.RoomTopic, userId);
  const canEdit = canEditAvatar || canEditName || canEditTopic;

  const avatarUrl = avatar;

  const [edit, setEdit] = useState(false);

  const handleCloseEdit = useCallback(() => setEdit(false), []);

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Profile</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        {edit ? (
          <RoomProfileEdit
            canEditAvatar={canEditAvatar}
            canEditName={canEditName}
            canEditTopic={canEditTopic}
            avatar={avatar}
            name={name ?? ''}
            topic={topic ?? ''}
            onClose={handleCloseEdit}
          />
        ) : (
          // On a phone the picture goes above the name, which then has the
          // whole width.
          <Box gap="400" direction={phone ? 'ColumnReverse' : undefined}>
            <Box grow="Yes" direction="Column" gap="300">
              <Box direction="Column" gap="100">
                <Text className={BreakWord} size="H5">
                  {name ?? 'Unknown'}
                </Text>
                {topic && (
                  <Text className={classNames(BreakWord, LineClamp3)} size="T200">
                    <Linkify options={LINKIFY_OPTS}>{topic}</Linkify>
                  </Text>
                )}
              </Box>
              {canEdit && (
                <Box gap="200">
                  <Chip
                    variant="Secondary"
                    fill="Soft"
                    radii="300"
                    before={<Icon size="50" src={Icons.Pencil} />}
                    onClick={() => setEdit(true)}
                    outlined
                  >
                    <Text size="B300">Edit</Text>
                  </Chip>
                </Box>
              )}
            </Box>
            <Box shrink="No">
              <Avatar size="500" radii="300">
                <RoomAvatar
                  roomId={roomId}
                  src={avatarUrl}
                  alt={name}
                  renderFallback={() => (
                    <RoomIcon
                      size="400"
                      joinRule={summary.joinRule ?? 'invite'}
                      roomType={summary.roomType}
                      filled
                    />
                  )}
                />
              </Avatar>
            </Box>
          </Box>
        )}
      </SequenceCard>
    </Box>
  );
}
