import { notifier } from '../../../host/ways';
import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Box, Text, Scroll, Switch, Button } from 'folds';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { loggedInAccounts } from '../../../state/backend';
import { useAccount, useBackend, useStreamItem, useStreamItems } from '../../../../backend/hooks';
import { AsyncStatus, lastData, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { AccountDataList } from '../../common-settings/developer-tools/AccountDataList';
import { useDeveloperAccountData } from '../../common-settings/developer-tools/useDeveloperAccountData';
import { AccountDataEditor } from '../../common-settings/developer-tools/AccountDataEditor';
import { copyAccessToken, showDeveloperTools } from '../../../../backend/accessTokenClipboard';
import { diagnosticsReport, stallsReport } from '../../../utils/diagnostics';
import { objectUrlStats } from '../../../utils/media/objectUrls';
import { getMediaCacheStats } from '../../../utils/media-cache';
import { copyToClipboard } from '../../../utils/dom';
import {
  downgradedPushes,
  DowngradedPushes,
} from '../../../utils/androidNotifications';

/**
 * What Copy Diagnostics copies: the tab's media, connection and read record
 * (`utils/diagnostics`), with what its media caches hold now, when the
 * accounts' syncs brought nothing (`stalls`), and in the Android app the
 * pushes that came at a lowered priority. No message text, token or ID in the
 * clear.
 */
export const diagnosticsText = (
  stalls: ReturnType<typeof stallsReport> = [],
  lowered?: DowngradedPushes
): string =>
  JSON.stringify(
    {
      ...diagnosticsReport(lowered),
      syncStalls: stalls,
      objectUrls: objectUrlStats(),
      mediaCache: {
        thumbnail: getMediaCacheStats('thumbnail'),
        full: getMediaCacheStats('full'),
        pack: getMediaCacheStats('pack'),
        avatar: getMediaCacheStats('avatar'),
      },
    },
    null,
    2
  );

/** How often the stalls are read again while the settings are open. */
const STALLS_EVERY = 10_000;

/** Every account's noted stalls, kept current while `shown`. */
const useSyncStalls = (shown: boolean) => {
  const client = useBackend();
  const accounts = useStreamItems('accounts', {}, undefined);
  const stalls = useRef<ReturnType<typeof stallsReport>>([]);
  const ids = loggedInAccounts(accounts)
    .map(({ account }) => account)
    .join(' ');
  useEffect(() => {
    if (!shown) return undefined;
    let gone = false;
    const read = async () => {
      const all = await Promise.all(
        ids
          .split(' ')
          .filter(Boolean)
          .map(async (account) => ({
            account,
            stalls: await client.request('session.syncStalls', {}, account).catch(() => []),
          }))
      );
      if (!gone) stalls.current = stallsReport(all);
    };
    read();
    const timer = window.setInterval(read, STALLS_EVERY);
    return () => {
      gone = true;
      window.clearInterval(timer);
    };
  }, [client, ids, shown]);
  return stalls;
};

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
  const data = lastData(accountData);
  // The native host copies a token only while this page shows the account
  // with the switch on.
  useEffect(() => {
    if (!developerTools) return undefined;
    showDeveloperTools(account).catch(() => undefined);
    return () => {
      showDeveloperTools(null).catch(() => undefined);
    };
  }, [developerTools, account]);
  const [diagnosticsCopied, setDiagnosticsCopied] = useState<boolean>();
  // Read ahead: a copy must follow the click at once.
  const stalls = useSyncStalls(developerTools);
  const copyDiagnostics = async () => {
    // Copied without a wait elsewhere: a browser allows it only in the click.
    // At most a moment: with the app's way to the page dead, the answer
    // never comes, and the diagnostics are wanted most then.
    const lowered = notifier() === 'android'
      ? await Promise.race([
          downgradedPushes().catch(() => undefined),
          new Promise<undefined>((resolve) => {
            setTimeout(() => resolve(undefined), 1_000);
          }),
        ])
      : undefined;
    setDiagnosticsCopied(await copyToClipboard(diagnosticsText(stalls.current, lowered)));
  };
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
        entries={data}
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
                    <SettingTile
                      title="Diagnostics"
                      description={
                        notifier() === 'android'
                          ? 'Copy what Dirac recorded of its media, its connection, the rooms it marked as read and the pushes Android delivered at a lower priority, for a bug report. It holds no messages, tokens or IDs.'
                          : 'Copy what this tab recorded of its media, its connection and the rooms it marked as read, for a bug report. It holds no messages, tokens or IDs.'
                      }
                      after={
                        <Button
                          onClick={copyDiagnostics}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                        >
                          <Text size="B300">Copy Diagnostics</Text>
                        </Button>
                      }
                    />
                    {diagnosticsCopied !== undefined && (
                      <Text role={diagnosticsCopied ? 'status' : 'alert'} size="T200">
                        {diagnosticsCopied
                          ? 'Diagnostics copied.'
                          : 'Could not copy the diagnostics.'}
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
