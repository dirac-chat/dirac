import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, Scroll, Switch, Button } from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useAccount, useStreamItem } from '../../../../backend/hooks';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { AccountDataList } from '../../common-settings/developer-tools/AccountDataList';
import { useDeveloperAccountData } from '../../common-settings/developer-tools/useDeveloperAccountData';
import { AccountDataEditor } from '../../common-settings/developer-tools/AccountDataEditor';
import { copyAccessToken, showDeveloperTools } from '../../../../backend/accessTokenClipboard';

type DeveloperToolsProps = {
  requestClose: () => void;
};
export function DeveloperTools({ requestClose }: DeveloperToolsProps) {
  const account = useAccount();
  const summary = useStreamItem('accounts', {}, undefined, account);
  const slot = summary?.slot;
  const [developerTools, setDeveloperTools] = useSetting(settingsAtom, 'developerTools');
  const [expand, setExpand] = useState(false);
  const [accountDataType, setAccountDataType] = useState<string | null>();

  const { list: accountData, save: submitAccountData } = useDeveloperAccountData(
    developerTools && expand
  );
  const data = accountData.status === AsyncStatus.Success ? accountData.data : undefined;
  // The native host copies a token only while this page shows the account
  // with the switch on.
  useEffect(() => {
    if (!developerTools) return undefined;
    showDeveloperTools(account).catch(() => undefined);
    return () => {
      showDeveloperTools(null).catch(() => undefined);
    };
  }, [developerTools, account]);
  const [copyState, copy] = useAsyncCallback(
    useCallback(async () => {
      if (!slot) throw new Error('The active session is unavailable.');
      await copyAccessToken(account, slot);
    }, [account, slot])
  );

  if (accountDataType !== undefined) {
    return (
      <AccountDataEditor
        type={accountDataType ?? undefined}
        content={accountDataType ? data?.get(accountDataType) : undefined}
        submitChange={submitAccountData}
        requestClose={() => setAccountDataType(undefined)}
      />
    );
  }

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              Developer Tools
            </Text>
          </Box>
          <Box shrink="No">
            <SettingsHeaderClose onClick={requestClose} />
          </Box>
        </Box>
      </PageHeader>
      <Box grow="Yes">
        <Scroll hideTrack visibility="Hover">
          <PageContent className={SettingsPageContent}>
            <Box direction="Column" gap="700">
              <Box direction="Column" gap="100">
                <Text size="L400">Options</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <SettingTile
                    title="Enable Developer Tools"
                    after={
                      <Switch
                        variant="Primary"
                        aria-label="Enable Developer Tools"
                        value={developerTools}
                        onChange={setDeveloperTools}
                      />
                    }
                  />
                </SequenceCard>
                {developerTools && (
                  <SequenceCard
                    className={SequenceCardStyle}
                    variant="SurfaceVariant"
                    direction="Column"
                    gap="400"
                  >
                    <SettingTile
                      title="Access Token"
                      description="Copy access token to clipboard."
                      after={
                        <Button
                          onClick={() => copy().catch(() => undefined)}
                          disabled={!slot || copyState.status === AsyncStatus.Loading}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                        >
                          <Text size="B300">Copy</Text>
                        </Button>
                      }
                    />
                    {copyState.status === AsyncStatus.Error && (
                      <Text role="alert" size="T200">
                        Could not copy the access token.
                      </Text>
                    )}
                  </SequenceCard>
                )}
              </Box>
              {developerTools && (
                <Box direction="Column" gap="100">
                  <Text size="L400">Account Data</Text>
                  <AccountDataList
                    title="Global"
                    description="Data stored in your global account data."
                    data={accountData}
                    expand={expand}
                    onExpandToggle={setExpand}
                    onSelect={setAccountDataType}
                  />
                </Box>
              )}
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
