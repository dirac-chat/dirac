import React, { ChangeEventHandler, FormEventHandler, useCallback, useState } from 'react';
import {
  Box,
  Button,
  Chip,
  Icon,
  IconButton,
  Icons,
  Input,
  Spinner,
  Text,
  color,
  config,
} from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useCommand } from '../../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { isUserId } from '../../../utils/matrix';
import { useBlockedMentions } from '../../../hooks/useBlockedMentions';
import { useAlive } from '../../../hooks/useAlive';

function BlockMentionsInput() {
  const command = useCommand();
  const [userId, setUserId] = useState<string>('');
  const [error, setError] = useState<string>();
  const alive = useAlive();

  const [blockState, block] = useAsyncCallback(
    useCallback(
      async (uId: string) => {
        await command('notifications.setBlockedMention', { userId: uId, blocked: true });
      },
      [command]
    )
  );
  const saving = blockState.status === AsyncStatus.Loading;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    setUserId(evt.currentTarget.value);
    if (error) setError(undefined);
  };

  const handleReset = () => {
    setUserId('');
    setError(undefined);
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (saving) return;

    const target = evt.target as HTMLFormElement | undefined;
    const userIdInput = target?.userIdInput as HTMLInputElement | undefined;
    const uId = userIdInput?.value.trim();
    if (!uId) return;

    if (!isUserId(uId)) {
      setError('Enter a Matrix user ID like @user:server.');
      return;
    }

    setError(undefined);
    block(uId).then(
      () => {
        if (alive()) {
          setUserId('');
        }
      },
      (err) => {
        if (alive()) {
          setError(err instanceof Error ? err.message : 'Could not save to your homeserver.');
        }
      }
    );
  };

  return (
    <Box direction="Column" gap="200">
      <Box as="form" onSubmit={handleSubmit} gap="200" aria-disabled={saving}>
        <Box grow="Yes" direction="Column">
          <Input
            required
            name="userIdInput"
            placeholder="@user:server"
            value={userId}
            onChange={handleChange}
            variant="Secondary"
            radii="300"
            style={{ paddingRight: config.space.S200 }}
            readOnly={saving}
            after={
              userId &&
              !saving && (
                <IconButton
                  type="reset"
                  onClick={handleReset}
                  size="300"
                  radii="300"
                  variant="Secondary"
                  aria-label="Clear"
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
          disabled={saving}
        >
          {saving && <Spinner variant="Secondary" size="300" />}
          <Text size="B400">Block</Text>
        </Button>
      </Box>
      {error && (
        <Text size="T200" style={{ color: color.Critical.Main }}>
          {error}
        </Text>
      )}
    </Box>
  );
}

function BlockedMentionChip({
  userId,
  onError,
}: {
  userId: string;
  onError: (message: string | undefined) => void;
}) {
  const command = useCommand();
  const alive = useAlive();
  const [allowState, allow] = useAsyncCallback(
    useCallback(
      () => command('notifications.setBlockedMention', { userId, blocked: false }),
      [command, userId]
    )
  );

  const handleAllow = () => {
    onError(undefined);
    allow().catch((err) => {
      if (alive()) {
        onError(err instanceof Error ? err.message : 'Could not save to your homeserver.');
      }
    });
  };

  const saving = allowState.status === AsyncStatus.Loading;
  return (
    <Chip
      variant="Secondary"
      radii="Pill"
      after={
        saving ? <Spinner variant="Secondary" size="100" /> : <Icon src={Icons.Cross} size="100" />
      }
      onClick={handleAllow}
      disabled={saving}
      title={`Allow mentions from ${userId}`}
    >
      <Text size="T200" truncate>
        {userId}
      </Text>
    </Chip>
  );
}

export function BlockedMentionsNotifications() {
  const blockedMentions = useBlockedMentions();
  const [chipError, setChipError] = useState<string>();

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">Blocked Mentions</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Block Mentions"
          description="Treat messages from these people like ordinary messages, even when they mention you, @room, or match a keyword. Chats set to notify for every message can still alert you. Synced with your account."
        >
          <Box direction="Column" gap="300">
            <BlockMentionsInput />
            {blockedMentions.length > 0 && (
              <Box direction="Column" gap="100">
                <Text size="L400">Users</Text>
                <Box wrap="Wrap" gap="200">
                  {blockedMentions.map((userId) => (
                    <BlockedMentionChip key={userId} userId={userId} onError={setChipError} />
                  ))}
                </Box>
              </Box>
            )}
            {chipError && (
              <Text size="T200" style={{ color: color.Critical.Main }}>
                {chipError}
              </Text>
            )}
          </Box>
        </SettingTile>
      </SequenceCard>
    </Box>
  );
}
