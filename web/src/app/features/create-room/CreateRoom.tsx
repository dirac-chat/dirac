import React, {
  FormEventHandler,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  useId,
} from 'react';
import {
  Box,
  Button,
  Chip,
  color,
  config,
  Icon,
  Icons,
  Input,
  Spinner,
  Text,
  TextArea,
} from 'folds';
import { useSetAtom } from 'jotai';
import { atomsOwnerKey } from '../../state/hooks/useBindAtoms';
import { SettingTile, SettingSwitch } from '../../components/setting-tile';
import { SequenceCard } from '../../components/sequence-card';
import {
  creatorsSupported,
  knockRestrictedSupported,
  knockSupported,
  restrictedSupported,
} from '../../utils/matrix';
import { useAccount, useCommand, useSignIn } from '../../../backend/hooks';
import { BackendError } from '../../../backend/client';
import { millisecondsToMinutes, replaceSpaceWithDash } from '../../utils/common';
import { AsyncStatus, useAsyncCallback } from '../../hooks/useAsyncCallback';
import { useCapabilities } from '../../hooks/useCapabilities';
import { useAlive } from '../../hooks/useAlive';
import { ErrorCode } from '../../cs-errorcode';
import {
  CallsNotAllowedError,
  keepUnlisted,
  NotListedError,
  NotListedNotice,
  Repairs,
  keepUnlistedForAtom,
  Unresolved,
  AdditionalCreatorInput,
  allowCallsForMembers,
  createRoom,
  CreatedRoom,
  CreateRoomAliasInput,
  CreateRoomData,
  CreateRoomAccess,
  CreateRoomAccessSelector,
  RoomVersionSelector,
  useAdditionalCreators,
  CreateRoomType,
} from '../../components/create-room';
import { RoomType } from '../../../types/matrix/room';
import { CreateRoomTypeSelector } from '../../components/create-room/CreateRoomTypeSelector';
import { getRoomIconSrc } from '../../utils/room';

const getCreateRoomAccessToIcon = (access: CreateRoomAccess, type?: CreateRoomType) => {
  const isVoiceRoom = type === CreateRoomType.VoiceRoom;

  let joinRule = 'public';
  if (access === CreateRoomAccess.Restricted) joinRule = 'restricted';
  if (access === CreateRoomAccess.Private) joinRule = 'knock';

  return getRoomIconSrc(Icons, isVoiceRoom ? RoomType.Call : undefined, joinRule);
};

const getCreateRoomTypeToIcon = (type: CreateRoomType) => {
  if (type === CreateRoomType.VoiceRoom) return Icons.VolumeHigh;
  return Icons.Hash;
};

type CreateRoomFormProps = {
  defaultAccess?: CreateRoomAccess;
  defaultType?: CreateRoomType;
  /** The space the room is created in. */
  spaceId?: string;
  onCreate?: (roomId: string) => void;
};
export function CreateRoomForm({
  defaultAccess,
  defaultType,
  spaceId: space,
  onCreate,
}: CreateRoomFormProps) {
  const id = useId();
  const command = useCommand();
  const ownUserId = useAccount();
  const alive = useAlive();
  // A repair left when the form closes stays the account's that made it,
  // also when its request comes back after a switch to another account.
  const keepUnlistedFor = useSetAtom(keepUnlistedForAtom);
  const owner = atomsOwnerKey(ownUserId, useSignIn());
  const keepForLobby = useCallback(
    (failure: Unresolved) => keepUnlistedFor({ owner, failure }),
    [keepUnlistedFor, owner]
  );

  const capabilities = useCapabilities();
  const roomVersions = capabilities['m.room_versions'];
  const [selectedRoomVersion, selectRoomVersion] = useState(roomVersions?.default ?? '1');
  useEffect(() => {
    // capabilities load async
    selectRoomVersion(roomVersions?.default ?? '1');
  }, [roomVersions?.default]);

  const allowRestricted = !!space && restrictedSupported(selectedRoomVersion);

  const [type, setType] = useState(defaultType ?? CreateRoomType.TextRoom);
  const [access, setAccess] = useState(
    defaultAccess ?? (allowRestricted ? CreateRoomAccess.Restricted : CreateRoomAccess.Private)
  );
  const allowAdditionalCreators = creatorsSupported(selectedRoomVersion);
  const { additionalCreators, addAdditionalCreator, removeAdditionalCreator } =
    useAdditionalCreators();
  const [federation, setFederation] = useState(true);
  const [encryption, setEncryption] = useState(false);
  const [knock, setKnock] = useState(false);
  const [advance, setAdvance] = useState(false);

  const allowKnock = access === CreateRoomAccess.Private && knockSupported(selectedRoomVersion);
  const allowKnockRestricted =
    access === CreateRoomAccess.Restricted && knockRestrictedSupported(selectedRoomVersion);

  const handleRoomVersionChange = (version: string) => {
    if (!restrictedSupported(version)) {
      setAccess(CreateRoomAccess.Private);
    }
    selectRoomVersion(version);
  };

  const [createState, create] = useAsyncCallback<
    CreatedRoom,
    Error | BackendError,
    [CreateRoomData]
  >(useCallback((data) => createRoom(command, ownUserId, data), [command, ownUserId]));
  // The room was made, but its members could not be let into its calls.
  const [callsFailed, setCallsFailed] = useState<{ roomId: string; message: string }>();
  const [callsRetrying, setCallsRetrying] = useState(false);
  // The room was made but left out of its space, and was listed again since.
  const [listed, setListed] = useState(false);
  // A room made whose only failure is its calls: that repair alone.
  const [callsOnly, setCallsOnly] = useState<Repairs>();
  // The notice's repair runs.
  const [listing, setListing] = useState(false);
  const loading = createState.status === AsyncStatus.Loading;
  const error = createState.status === AsyncStatus.Error ? createState.error : undefined;
  // A room created but not listed is not created again: it is listed again from the notice.
  const listingLeft = error instanceof NotListedError && !listed;
  // What of the created room is left to repair, shared with the notice: its
  // repairs run one at a time.
  const repairs = useMemo(
    () =>
      error instanceof NotListedError
        ? new Repairs(
            { listing: true, calls: error.callsError !== undefined },
            {
              roomId: error.roomId,
              parentId: error.parentId,
              listingError: error,
              callsError: error.callsError,
            }
          )
        : callsOnly,
    [error, callsOnly]
  );
  // Closing the form hands the lobby what is still left to repair, with its
  // latest failure: at once, or when the repair running then ends.
  const repairsRef = useRef(repairs);
  repairsRef.current = repairs;
  useEffect(() => () => repairsRef.current?.close(keepForLobby), [keepForLobby]);
  const disabled =
    createState.status === AsyncStatus.Loading ||
    error instanceof NotListedError ||
    callsFailed !== undefined;

  const retryCalls = () => {
    if (!callsFailed || !repairs?.begin('calls')) return;
    const room = repairs;
    const { roomId } = callsFailed;
    setCallsRetrying(true);
    allowCallsForMembers(command, roomId).then(
      () => {
        const open = room.end('calls', true);
        if (!alive()) return;
        // A room still to be listed in its space stays for its own notice.
        if (open) onCreate?.(roomId);
        else {
          setCallsRetrying(false);
          setCallsFailed(undefined);
        }
      },
      (retryError: unknown) => {
        room.end('calls', false, retryError);
        if (!alive()) return;
        setCallsRetrying(false);
        setCallsFailed({
          roomId,
          message: retryError instanceof Error ? retryError.message : String(retryError),
        });
      }
    );
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (disabled) return;
    const form = evt.currentTarget;

    const nameInput = form.nameInput as HTMLInputElement | undefined;
    const topicTextArea = form.topicTextAria as HTMLTextAreaElement | undefined;
    const aliasInput = form.aliasInput as HTMLInputElement | undefined;
    const roomName = nameInput?.value.trim();
    const roomTopic = topicTextArea?.value.trim();
    const aliasLocalPart =
      aliasInput && aliasInput.value ? replaceSpaceWithDash(aliasInput.value) : undefined;

    if (!roomName) return;
    const publicRoom = access === CreateRoomAccess.Public;
    let roomKnock = false;
    if (allowKnock && access === CreateRoomAccess.Private) {
      roomKnock = knock;
    }
    if (allowKnockRestricted && access === CreateRoomAccess.Restricted) {
      roomKnock = knock;
    }

    let roomType: RoomType | undefined;
    if (type === CreateRoomType.VoiceRoom) roomType = RoomType.Call;

    create({
      version: selectedRoomVersion,
      type: roomType,
      parent: space,
      access,
      name: roomName,
      topic: roomTopic || undefined,
      aliasLocalPart: publicRoom ? aliasLocalPart : undefined,
      encryption: publicRoom ? false : encryption,
      knock: roomKnock,
      allowFederation: federation,
      additionalCreators: allowAdditionalCreators ? additionalCreators : undefined,
    })
      .then(({ roomId, callsError }) => {
        if (!alive()) {
          // Created after the form closed: the lobby offers the calls repair.
          if (callsError) keepForLobby(new CallsNotAllowedError(roomId, space, callsError));
          return;
        }
        if (callsError) {
          setCallsOnly(
            new Repairs({ listing: false, calls: true }, { roomId, parentId: space, callsError })
          );
          setCallsFailed({ roomId, message: callsError.message });
        } else onCreate?.(roomId);
      })
      .catch((failure) => {
        // Not listed in its space, and its calls not set up either: both
        // are said, and both can be repaired.
        if (alive() && failure instanceof NotListedError && failure.callsError) {
          setCallsFailed({ roomId: failure.roomId, message: failure.callsError.message });
        }
        keepUnlisted(failure, alive(), keepForLobby);
      });
  };

  return (
    <Box as="form" onSubmit={handleSubmit} grow="Yes" direction="Column" gap="500">
      {!space && (
        <Box direction="Column" gap="100">
          <Text size="L400">Type</Text>
          <CreateRoomTypeSelector
            value={type}
            onSelect={setType}
            disabled={disabled}
            getIcon={getCreateRoomTypeToIcon}
          />
        </Box>
      )}
      <Box direction="Column" gap="100">
        <Text size="L400">Access</Text>
        <CreateRoomAccessSelector
          value={access}
          onSelect={setAccess}
          canRestrict={allowRestricted}
          disabled={disabled}
          getIcon={(roomAccess) => getCreateRoomAccessToIcon(roomAccess, type)}
        />
      </Box>
      <Box shrink="No" direction="Column" gap="100">
        <Text id={`${id}name`} size="L400">
          Name
        </Text>
        <Input
          aria-labelledby={`${id}name`}
          required
          before={<Icon size="100" src={getCreateRoomAccessToIcon(access, type)} />}
          name="nameInput"
          autoFocus
          size="500"
          variant="SurfaceVariant"
          radii="400"
          autoComplete="off"
          disabled={disabled}
        />
      </Box>
      <Box shrink="No" direction="Column" gap="100">
        <Text id={`${id}topic`} size="L400">
          Topic (Optional)
        </Text>
        <TextArea
          aria-labelledby={`${id}topic`}
          name="topicTextAria"
          size="500"
          variant="SurfaceVariant"
          radii="400"
          disabled={disabled}
        />
      </Box>

      {access === CreateRoomAccess.Public && <CreateRoomAliasInput disabled={disabled} />}

      <Box shrink="No" direction="Column" gap="100">
        <Box gap="200" alignItems="End">
          <Text size="L400">Options</Text>
          <Box grow="Yes" justifyContent="End">
            <Chip
              radii="Pill"
              before={<Icon src={advance ? Icons.ChevronTop : Icons.ChevronBottom} size="50" />}
              onClick={() => setAdvance(!advance)}
              type="button"
            >
              <Text size="T200">Advanced Options</Text>
            </Chip>
          </Box>
        </Box>
        {allowAdditionalCreators && (
          <SequenceCard
            style={{ padding: config.space.S300 }}
            variant="SurfaceVariant"
            direction="Column"
            gap="500"
          >
            <AdditionalCreatorInput
              additionalCreators={additionalCreators}
              onSelect={addAdditionalCreator}
              onRemove={removeAdditionalCreator}
            />
          </SequenceCard>
        )}
        {access !== CreateRoomAccess.Public && (
          <>
            <SequenceCard
              style={{ padding: config.space.S300 }}
              variant="SurfaceVariant"
              direction="Column"
              gap="500"
            >
              <SettingTile
                title="End-to-End Encryption"
                description="Once this feature is enabled, it can't be disabled after the room is created."
                after={
                  <SettingSwitch
                    variant="Primary"
                    value={encryption}
                    onChange={setEncryption}
                    disabled={disabled}
                  />
                }
              />
            </SequenceCard>
            {advance && (allowKnock || allowKnockRestricted) && (
              <SequenceCard
                style={{ padding: config.space.S300 }}
                variant="SurfaceVariant"
                direction="Column"
                gap="500"
              >
                <SettingTile
                  title="Knock to Join"
                  description="Anyone can send request to join this room."
                  after={
                    <SettingSwitch
                      variant="Primary"
                      value={knock}
                      onChange={setKnock}
                      disabled={disabled}
                    />
                  }
                />
              </SequenceCard>
            )}
          </>
        )}

        <SequenceCard
          style={{ padding: config.space.S300 }}
          variant="SurfaceVariant"
          direction="Column"
          gap="500"
        >
          <SettingTile
            title="Allow Federation"
            description="Users from other servers can join."
            after={
              <SettingSwitch
                variant="Primary"
                value={federation}
                onChange={setFederation}
                disabled={disabled}
              />
            }
          />
        </SequenceCard>
        {advance && (
          <RoomVersionSelector
            versions={roomVersions?.available ? Object.keys(roomVersions.available) : ['1']}
            value={selectedRoomVersion}
            onChange={handleRoomVersionChange}
            disabled={disabled}
          />
        )}
      </Box>

      {error instanceof NotListedError && listingLeft && (
        <NotListedNotice
          error={error}
          repairs={repairs}
          busy={callsRetrying}
          onBusy={setListing}
          // Said only once nothing is left to repair: its calls still to be
          // set up keep their own notice open.
          onListed={(roomId) => {
            setListed(true);
            onCreate?.(roomId);
          }}
        />
      )}
      {error && !(error instanceof NotListedError) && (
        <Box style={{ color: color.Critical.Main }} alignItems="Center" gap="200">
          <Icon src={Icons.Warning} filled size="100" />
          <Text size="T300" style={{ color: color.Critical.Main }}>
            <b>
              {error instanceof BackendError && error.errcode === ErrorCode.M_LIMIT_EXCEEDED
                ? `Server rate-limited your request for ${millisecondsToMinutes(
                    error.matrix?.retryAfterMs ?? 0
                  )} minutes!`
                : error.message}
            </b>
          </Text>
        </Box>
      )}
      {callsFailed && (
        <Box direction="Column" gap="200" role="alert">
          <Box style={{ color: color.Critical.Main }} alignItems="Center" gap="200">
            <Icon src={Icons.Warning} filled size="100" />
            <Text size="T300" style={{ color: color.Critical.Main }}>
              <b>
                The room was created, but its members cannot join its calls yet:{' '}
                {callsFailed.message}
              </b>
            </Text>
          </Box>
          <Box gap="200">
            <Button
              type="button"
              size="300"
              variant="Primary"
              fill="Soft"
              radii="400"
              disabled={callsRetrying || listing}
              onClick={retryCalls}
              before={callsRetrying && <Spinner variant="Primary" fill="Soft" size="100" />}
            >
              <Text size="B300">Try Again</Text>
            </Button>
            <Button
              type="button"
              size="300"
              variant="Secondary"
              fill="Soft"
              radii="400"
              disabled={callsRetrying || listing}
              onClick={() => onCreate?.(callsFailed.roomId)}
            >
              <Text size="B300">Open the Room</Text>
            </Button>
          </Box>
        </Box>
      )}
      <Box shrink="No" direction="Column" gap="200">
        <Button
          type="submit"
          size="500"
          variant="Primary"
          radii="400"
          disabled={disabled}
          before={loading && <Spinner variant="Primary" fill="Solid" size="200" />}
        >
          <Text size="B500">Create</Text>
        </Button>
      </Box>
    </Box>
  );
}
