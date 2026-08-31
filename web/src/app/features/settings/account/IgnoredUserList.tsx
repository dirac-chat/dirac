import React, { ChangeEventHandler, FormEventHandler, useCallback, useState } from 'react';
import { Box, Button, Chip, Icon, IconButton, Icons, Input, Spinner, Switch, Text, config } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useMatrixClient } from '../../../hooks/useMatrixClient';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { isUserId } from '../../../utils/matrix';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { useAlive } from '../../../hooks/useAlive';
import { hiddenUserMediaKey } from '../../../state/hiddenMedia';
import { useFilteredMediaUsers, useSetMediaHidden } from '../../../state/hooks/hiddenMedia';
import { settingsAtom } from '../../../state/settings';
import { useSetting } from '../../../state/hooks/settings';

function IgnoreUserInput({ userList }: { userList: string[] }) {
  const mx = useMatrixClient();
  const [userId, setUserId] = useState<string>('');
  const alive = useAlive();

  const [ignoreState, ignore] = useAsyncCallback(
    useCallback(
      async (uId: string) => {
        await mx.setIgnoredUsers([...userList, uId]);
      },
      [mx, userList]
    )
  );
  const ignoring = ignoreState.status === AsyncStatus.Loading;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const uId = evt.currentTarget.value;
    setUserId(uId);
  };

  const handleReset = () => {
    setUserId('');
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (ignoring) return;

    const target = evt.target as HTMLFormElement | undefined;
    const userIdInput = target?.userIdInput as HTMLInputElement | undefined;
    const uId = userIdInput?.value.trim();
    if (!uId) return;

    if (!isUserId(uId)) return;

    ignore(uId).then(() => {
      if (alive()) {
        setUserId('');
      }
    });
  };

  return (
    <Box as="form" onSubmit={handleSubmit} gap="200" aria-disabled={ignoring}>
      <Box grow="Yes" direction="Column">
        <Input
          required
          name="userIdInput"
          value={userId}
          onChange={handleChange}
          variant="Secondary"
          radii="300"
          style={{ paddingRight: config.space.S200 }}
          readOnly={ignoring}
          after={
            userId &&
            !ignoring && (
              <IconButton
                type="reset"
                onClick={handleReset}
                size="300"
                radii="300"
                variant="Secondary"
              >
                <Icon src={Icons.Cross} size="100" />
              </IconButton>
            )
          }
        />
      </Box>
      <Button
        size="400"
        variant="Secondary"
        fill="Soft"
        outlined
        radii="300"
        type="submit"
        disabled={ignoring}
      >
        {ignoring && <Spinner variant="Secondary" size="300" />}
        <Text size="B400">Block</Text>
      </Button>
    </Box>
  );
}

function IgnoredUserChip({ userId, userList }: { userId: string; userList: string[] }) {
  const mx = useMatrixClient();
  const [unignoreState, unignore] = useAsyncCallback(
    useCallback(
      () => mx.setIgnoredUsers(userList.filter((uId) => uId !== userId)),
      [mx, userId, userList]
    )
  );

  const handleUnignore = () => unignore();

  const unIgnoring = unignoreState.status === AsyncStatus.Loading;
  return (
    <Chip
      variant="Secondary"
      radii="Pill"
      after={
        unIgnoring ? (
          <Spinner variant="Secondary" size="100" />
        ) : (
          <Icon src={Icons.Cross} size="100" />
        )
      }
      onClick={handleUnignore}
      disabled={unIgnoring}
    >
      <Text size="T200" truncate>
        {userId}
      </Text>
    </Chip>
  );
}

function BlockedUsersCard() {
  const ignoredUsers = useIgnoredUsers();

  return (
    <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column" gap="400">
      <SettingTile
        title="Select User"
        description="Prevent receiving messages or invites from user by adding their userId."
      >
        <Box direction="Column" gap="300">
          <IgnoreUserInput userList={ignoredUsers} />
          {ignoredUsers.length > 0 && (
            <Box direction="Inherit" gap="100">
              <Text size="L400">Users</Text>
              <Box wrap="Wrap" gap="200">
                {ignoredUsers.map((userId) => (
                  <IgnoredUserChip key={userId} userId={userId} userList={ignoredUsers} />
                ))}
              </Box>
            </Box>
          )}
        </Box>
      </SettingTile>
    </SequenceCard>
  );
}

function HideMediaUserInput() {
  const [userId, setUserId] = useState<string>('');
  const setMediaHidden = useSetMediaHidden();

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    setUserId(evt.currentTarget.value);
  };

  const handleReset = () => {
    setUserId('');
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    const uId = userId.trim();
    if (!uId || !isUserId(uId)) return;

    setMediaHidden({ type: 'HIDE', key: hiddenUserMediaKey(uId) });
    setUserId('');
  };

  return (
    <Box as="form" onSubmit={handleSubmit} gap="200">
      <Box grow="Yes" direction="Column">
        <Input
          required
          name="userIdInput"
          value={userId}
          onChange={handleChange}
          variant="Secondary"
          radii="300"
          style={{ paddingRight: config.space.S200 }}
          after={
            userId && (
              <IconButton
                type="reset"
                onClick={handleReset}
                size="300"
                radii="300"
                variant="Secondary"
              >
                <Icon src={Icons.Cross} size="100" />
              </IconButton>
            )
          }
        />
      </Box>
      <Button size="400" variant="Secondary" fill="Soft" outlined radii="300" type="submit">
        <Text size="B400">Hide Media</Text>
      </Button>
    </Box>
  );
}

function HiddenMediaUsersCard() {
  const hiddenMediaUsers = useFilteredMediaUsers();
  const setMediaHidden = useSetMediaHidden();
  const [syncHiddenMediaLists, setSyncHiddenMediaLists] = useSetting(
    settingsAtom,
    'syncHiddenMediaLists'
  );

  return (
    <SequenceCard className={SequenceCardStyle} variant="SurfaceVariant" direction="Column" gap="400">
      <SettingTile
        title="Select User"
        description={
          'Blur all media and link previews a user posts by adding their userId. ' +
          'Their media shows behind a "Filtered" chip until you choose to reveal it. ' +
          'Unlike blocking, their messages still arrive — only the media is hidden. ' +
          'You can also toggle this from the context menu of any of their messages, ' +
          'or from their profile.'
        }
      >
        <Box direction="Column" gap="300">
          <HideMediaUserInput />
          {hiddenMediaUsers.length > 0 && (
            <Box direction="Inherit" gap="100">
              <Text size="L400">Users</Text>
              <Box wrap="Wrap" gap="200">
                {hiddenMediaUsers.map((userId) => (
                  <Chip
                    key={userId}
                    variant="Secondary"
                    radii="Pill"
                    after={<Icon src={Icons.Cross} size="100" />}
                    onClick={() =>
                      setMediaHidden({ type: 'SHOW', key: hiddenUserMediaKey(userId) })
                    }
                  >
                    <Text size="T200" truncate>
                      {userId}
                    </Text>
                  </Chip>
                ))}
              </Box>
            </Box>
          )}
        </Box>
      </SettingTile>
      <SettingTile
        title="Sync Across Devices"
        description={
          'Share this list — and per-room "Disable Media Auto Load" choices — ' +
          'between all your devices through your account. Turn off to keep this ' +
          'device’s lists independent — for example, hide someone’s media only ' +
          'on mobile. This choice itself applies to this device only.'
        }
        after={
          <Switch
            variant="Primary"
            value={syncHiddenMediaLists}
            onChange={setSyncHiddenMediaLists}
          />
        }
      />
    </SequenceCard>
  );
}

type UserListTab = 'blocked' | 'hiddenMedia';

// Blocked users and hidden-media users share one tabbed section so both
// moderation lists live in the same place. Tabs (instead of stacking cards)
// keep the Account page from scrolling and give the media filter the same
// visibility as blocking.
export function IgnoredUserList() {
  const [tab, setTab] = useState<UserListTab>('blocked');

  const renderTab = (value: UserListTab, label: string) => {
    const selected = tab === value;
    return (
      <Chip
        variant={selected ? 'Secondary' : 'SurfaceVariant'}
        outlined={selected}
        radii="Pill"
        role="tab"
        aria-selected={selected}
        onClick={() => setTab(value)}
      >
        <Text size="L400">{label}</Text>
      </Chip>
    );
  };

  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" gap="200" role="tablist" aria-label="User lists">
        {renderTab('blocked', 'Blocked Users')}
        {renderTab('hiddenMedia', 'Hidden Media Users')}
      </Box>
      {tab === 'blocked' ? <BlockedUsersCard /> : <HiddenMediaUsersCard />}
    </Box>
  );
}
