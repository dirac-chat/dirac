import React, { ChangeEventHandler, FormEventHandler, useState } from 'react';
import { Box, Text, Badge, Button, config, IconButton, Icons, Icon, Spinner } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingInput, SettingTile } from '../../../components/setting-tile';
import { NotificationModeSwitcher } from './NotificationModeSwitcher';
import { KeywordMatchMode } from '../../../notifications/types';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import {
  useGlobalNotificationSettings,
  useSetNotificationSettings,
} from '../../../hooks/useNotificationSettings';

function KeywordInput() {
  const setNotificationSettings = useSetNotificationSettings();
  const [keyword, setKeyword] = useState<string>('');

  const [keywordState, addKeyword] = useAsyncCallback(
    async (k: string) => {
      setNotificationSettings((current) => ({
        ...current,
        keywords: [...current.keywords, k],
      }));
      setKeyword('');
    }
  );
  const addingKeyword = keywordState.status === AsyncStatus.Loading;

  const handleChange: ChangeEventHandler<HTMLInputElement> = (evt) => {
    const k = evt.currentTarget.value;
    setKeyword(k);
  };

  const handleReset = () => {
    setKeyword('');
  };

  const handleSubmit: FormEventHandler<HTMLFormElement> = (evt) => {
    evt.preventDefault();
    if (addingKeyword) return;

    const target = evt.target as HTMLFormElement | undefined;
    const keywordInput = target?.keywordInput as HTMLInputElement | undefined;
    const k = keywordInput?.value.trim();
    if (!k) return;

    addKeyword(k);
  };

  return (
    <Box as="form" onSubmit={handleSubmit} gap="200" aria-disabled={addingKeyword}>
      <Box grow="Yes" direction="Column">
        <SettingInput
          required
          name="keywordInput"
          value={keyword}
          onChange={handleChange}
          variant="Secondary"
          radii="300"
          style={{ paddingRight: config.space.S200 }}
          readOnly={addingKeyword}
          after={
            keyword &&
            !addingKeyword && (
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
        disabled={addingKeyword}
      >
        {addingKeyword && <Spinner variant="Secondary" size="300" />}
        <Text size="B400">Save</Text>
      </Button>
    </Box>
  );
}

type PushRulesProps = {
  keyword: string;
};

function KeywordCross({ keyword }: PushRulesProps) {
  const setNotificationSettings = useSetNotificationSettings();
  const [removeState, remove] = useAsyncCallback(
    async () =>
      setNotificationSettings((current) => ({
        ...current,
        keywords: current.keywords.filter((value) => value !== keyword),
      }))
  );

  const removing = removeState.status === AsyncStatus.Loading;
  return (
    <IconButton
      onClick={remove}
      size="300"
      radii="Pill"
      variant="Secondary"
      disabled={removing}
      aria-label={`Remove ${keyword}`}
    >
      {removing ? <Spinner size="100" /> : <Icon src={Icons.Cross} size="100" />}
    </IconButton>
  );
}

export function KeywordMessagesNotifications() {
  const notificationSettings = useGlobalNotificationSettings();
  const setNotificationSettings = useSetNotificationSettings();

  return (
    <Box direction="Column" gap="100">
      <Box alignItems="Center" justifyContent="SpaceBetween" gap="200">
        <Text size="L400">Keyword Messages</Text>
        <Box gap="100">
          <Text size="T200">Badge: </Text>
          <Badge radii="300" variant="Success" fill="Solid">
            <Text size="L400">1</Text>
          </Badge>
        </Box>
      </Box>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Keyword matching"
          description="Whole words matches test, but not testament. Substring also matches inside other words."
          after={
            <NotificationModeSwitcher<KeywordMatchMode>
              value={notificationSettings.keywordMatchMode ?? 'whole_word'}
              options={[
                { label: 'Whole words', value: 'whole_word' },
                { label: 'Substring', value: 'substring' },
              ]}
              onChange={(keywordMatchMode) =>
                setNotificationSettings((current) => ({ ...current, keywordMatchMode }))
              }
            />
          }
        />
        <SettingTile
          title="Select Keyword"
          description="Set a notification preference for message containing given keyword."
        >
          <KeywordInput />
        </SettingTile>
      </SequenceCard>
      {notificationSettings.keywords.map((keyword) => (
        <SequenceCard
          key={keyword}
          className={SequenceCardStyle}
          variant="SurfaceVariant"
          direction="Column"
          gap="400"
        >
          <SettingTile
            title={`"${keyword}"`}
            before={<KeywordCross keyword={keyword} />}
          />
        </SequenceCard>
      ))}
    </Box>
  );
}
