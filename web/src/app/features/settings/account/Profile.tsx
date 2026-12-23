import React, {
  ChangeEventHandler,
  FormEventHandler,
  useCallback,
  useEffect,
  useState,
} from 'react';
import {
  Box,
  Text,
  IconButton,
  Icon,
  Icons,
  Avatar,
  Button,
  Dialog,
  Header,
  config,
  Spinner,
} from 'folds';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingInput, SettingTile } from '../../../components/setting-tile';
import { getMxIdLocalPart } from '../../../utils/matrix';
import { UserAvatar } from '../../../components/user-avatar';
import { nameInitials } from '../../../utils/common';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useFilePicker } from '../../../hooks/useFilePicker';
import { markSaved, stopPropagation } from '../../../utils/keyboard';
import {
  AvatarUpload,
  AvatarUploadItem,
  AvatarOptimizationSwitch,
} from '../../../components/avatar/AvatarUpload';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useCapabilities } from '../../../hooks/useCapabilities';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { useAccount, useCommand, useStreamItem } from '../../../../backend/hooks';

type UserProfile = {
  displayName?: string;
  avatarUrl?: string;
};
type ProfileProps = {
  profile: UserProfile;
  userId: string;
};
function ProfileAvatar({ profile, userId }: ProfileProps) {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const command = useCommand();
  const capabilities = useCapabilities();
  const [alertRemove, setAlertRemove] = useState(false);
  const disableSetAvatar = capabilities['m.set_avatar_url']?.enabled === false;

  const defaultDisplayName = profile.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const { avatarUrl } = profile;

  const [item, setItem] = useState<AvatarUploadItem>();
  const [label, setLabel] = useState<string>();
  const [removeError, setRemoveError] = useState<string>();
  const [optimize] = useSetting(settingsAtom, 'optimizeAvatars');
  const pickFile = useFilePicker((file) => {
    setLabel(undefined);
    setItem({ id: crypto.randomUUID(), file, optimize });
  }, false);
  const handleUploaded = useCallback(
    async (mxc: string, result: string) => {
      await command('profile.setAvatar', { url: mxc });
      setItem(undefined);
      setLabel(result);
    },
    [command]
  );
  const handleRemoveAvatar = async () => {
    try {
      await command('profile.setAvatar', {});
      setAlertRemove(false);
      setRemoveError(undefined);
    } catch (error) {
      setRemoveError(error instanceof Error ? error.message : 'Unable to remove avatar');
    }
  };

  return (
    <SettingTile
      title={
        <Text as="span" size="L400">
          Avatar
        </Text>
      }
      after={
        <Avatar size="500" radii="300">
          <UserAvatar
            userId={userId}
            src={avatarUrl}
            renderFallback={() => <Text size="H4">{nameInitials(defaultDisplayName)}</Text>}
          />
        </Avatar>
      }
    >
      {item ? (
        <Box gap="200" direction="Column">
          <AvatarUpload
            key={item.id}
            item={item}
            onRemove={() => setItem(undefined)}
            onComplete={handleUploaded}
          />
        </Box>
      ) : (
        <Box gap="200">
          <Button
            onClick={() => pickFile('image/*')}
            size="300"
            variant="Secondary"
            fill="Soft"
            outlined
            radii="300"
            disabled={disableSetAvatar}
          >
            <Text size="B300">Upload</Text>
          </Button>
          {avatarUrl && (
            <Button
              size="300"
              variant="Critical"
              fill="None"
              radii="300"
              disabled={disableSetAvatar}
              onClick={() => setAlertRemove(true)}
            >
              <Text size="B300">Remove</Text>
            </Button>
          )}
        </Box>
      )}

      {label && (
        <Text size="T200" role="status">
          {label}
        </Text>
      )}
      {!phone && <AvatarOptimizationSwitch />}

      <DrawerOrModal
        open={alertRemove}
        desktopContent
        scope="remove-avatar"
        requestClose={() => setAlertRemove(false)}
        focusTrapOptions={{
          initialFocus: false,
          onDeactivate: () => setAlertRemove(false),
          clickOutsideDeactivates: true,
          escapeDeactivates: stopPropagation,
        }}
      >
        <Dialog variant="Surface">
          <Header
            style={{
              padding: `0 ${config.space.S200} 0 ${config.space.S400}`,
              borderBottomWidth: config.borderWidth.B300,
            }}
            variant="Surface"
            size="500"
          >
            <Box grow="Yes">
              <Text size="H4">Remove Avatar</Text>
            </Box>
            <IconButton
              size="300"
              onClick={() => setAlertRemove(false)}
              radii="300"
              aria-label="Close"
            >
              <Icon src={Icons.Cross} />
            </IconButton>
          </Header>
          <Box style={{ padding: config.space.S400 }} direction="Column" gap="400">
            <Box direction="Column" gap="200">
              <Text priority="400">Are you sure you want to remove profile avatar?</Text>
            </Box>
            {removeError && <Text role="alert">{removeError}</Text>}
            <Button variant="Critical" onClick={handleRemoveAvatar}>
              <Text size="B400">Remove</Text>
            </Button>
          </Box>
        </Dialog>
      </DrawerOrModal>
    </SettingTile>
  );
}

function ProfileDisplayName({ profile, userId }: ProfileProps) {
  const command = useCommand();
  const capabilities = useCapabilities();
  const disableSetDisplayname = capabilities['m.set_displayname']?.enabled === false;

  const defaultDisplayName = profile.displayName ?? getMxIdLocalPart(userId) ?? userId;
  const [displayName, setDisplayName] = useState<string>(defaultDisplayName);

  const [changeState, changeDisplayName] = useAsyncCallback(
    useCallback(
      async (name: string) => {
        await command('profile.setDisplayName', { displayName: name });
      },
      [command]
    )
  );
  const changingDisplayName = changeState.status === AsyncStatus.Loading;

  useEffect(() => {
    setDisplayName(defaultDisplayName);
  }, [defaultDisplayName]);

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const name = evt.currentTarget.value;
    setDisplayName(name);
  };

  const handleReset = () => {
    setDisplayName(defaultDisplayName);
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (changingDisplayName) return;

    const target = evt.target as HTMLFormElement | undefined;
    const displayNameInput = target?.displayNameInput as HTMLInputElement | undefined;
    const name = displayNameInput?.value;
    if (!name) return;

    changeDisplayName(name)
      // Saved: Escape in the field may close Settings again.
      .then(() => markSaved(displayNameInput))
      .catch(() => undefined);
  };

  const hasChanges = displayName !== defaultDisplayName;
  return (
    <SettingTile
      title={
        <Text as="span" size="L400">
          Display Name
        </Text>
      }
    >
      <Box direction="Column" grow="Yes" gap="100">
        <Box
          as="form"
          onSubmit={handleSubmit}
          gap="200"
          aria-disabled={changingDisplayName || disableSetDisplayname}
        >
          <Box grow="Yes" direction="Column">
            <SettingInput
              required
              name="displayNameInput"
              value={displayName}
              onChange={handleChange}
              variant="Secondary"
              radii="300"
              style={{ paddingRight: config.space.S200 }}
              readOnly={changingDisplayName || disableSetDisplayname}
              after={
                hasChanges &&
                !changingDisplayName && (
                  <IconButton
                    type="reset"
                    onClick={handleReset}
                    size="300"
                    radii="300"
                    variant="Secondary"
                    aria-label="Reset"
                  >
                    <Icon src={Icons.Cross} size="100" />
                  </IconButton>
                )
              }
            />
          </Box>
          <Button
            size="400"
            variant={hasChanges ? 'Success' : 'Secondary'}
            fill={hasChanges ? 'Solid' : 'Soft'}
            outlined
            radii="300"
            disabled={!hasChanges || changingDisplayName}
            type="submit"
          >
            {changingDisplayName && <Spinner variant="Success" fill="Solid" size="300" />}
            <Text size="B400">Save</Text>
          </Button>
        </Box>
      </Box>
    </SettingTile>
  );
}

export function Profile() {
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const userId = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, userId);
  const command = useCommand();
  // The homeserver is asked as the page opens, as before: one that does not
  // tell the sync of a change made on another device, to an account in no
  // room that would, is heard from this way.
  useEffect(() => {
    command('profile.refresh', {}).catch(() => undefined);
  }, [command]);
  const profile: UserProfile = {
    displayName: summary?.displayName,
    avatarUrl: summary?.avatarUrl,
  };

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Profile</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <ProfileAvatar userId={userId} profile={profile} />
        {/* On a phone the picture beside the upload buttons would squeeze the
            switch: it gets a row of its own under them. */}
        {phone && <AvatarOptimizationSwitch />}
        <ProfileDisplayName userId={userId} profile={profile} />
      </SequenceCard>
    </Box>
  );
}
