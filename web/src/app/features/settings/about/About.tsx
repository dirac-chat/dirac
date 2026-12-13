import { appAnswers, appCommand } from '../../../host/ways';
import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, Icon, Icons, Scroll, Button, Spinner, color, config } from 'folds';
import { useSetAtom } from 'jotai';
import { Page, PageContent, PageHeader } from '../../../components/page';
import { SettingsHeaderClose } from '../../../components/SettingsHeaderClose';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle, SettingsPageContent } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { DiracMark } from '../../../components/dirac-mark';
import { clientDisplayName, useClientConfig } from '../../../hooks/useClientConfig';
import { usePWAInstallState } from '../../../hooks/usePWAInstall';
import { pwaInstallAtom } from '../../../state/pwaInstall';
import { useAccount, useBackend, useSignIn } from '../../../../backend/hooks';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { UpdatesItem, chooseUpdates, followUpdates } from '../../../utils/desktop';
import { clearCacheAndReload } from '../../../utils/clearCache';
import { VersionLabel } from './VersionLabel';
import {
  StoreEncryption,
  storeEncryption,
  storeEncryptionText,
} from '../../../../backend/storeEncryption';
import { TERMS_URL } from '../../../pages/auth/TermsNotice';

type AboutProps = {
  requestClose: () => void;
  /** Closes the whole settings, as a reload did after Clear Cache & Reload. */
  closeSettings: () => void;
};

const SOURCE_CODE_URL = 'https://github.com/dirac-chat/dirac';
const RELEASES_URL = 'https://github.com/dirac-chat/dirac/releases';
const PRIVACY_URL = 'https://dirac.chat/privacy.html';

export function About({ requestClose, closeSettings }: AboutProps) {
  const clientConfig = useClientConfig();
  const displayName = clientDisplayName(clientConfig);
  const [appVersion, setAppVersion] = useState(__APP_VERSION__);
  const pwaState = usePWAInstallState();
  const setPWA = useSetAtom(pwaInstallAtom);
  const backend = useBackend();
  const account = useAccount();
  const signIn = useSignIn();
  const mediaClient = useMediaClient();
  const [encryption, setEncryption] = useState<StoreEncryption>();
  useEffect(() => {
    storeEncryption().then(setEncryption, () => undefined);
  }, []);
  const [updates, setUpdates] = useState<UpdatesItem>();
  useEffect(() => followUpdates(setUpdates), []);
  const encryptionText = storeEncryptionText(encryption);
  const [clearing, setClearing] = useState(false);
  const [clearError, setClearError] = useState<string>();
  const handleClearCache = useCallback(() => {
    setClearing(true);
    setClearError(undefined);
    clearCacheAndReload(backend, account, mediaClient, signIn).then(
      () => {
        setClearing(false);
        // What a reload did to the page: back where it was, settings closed.
        closeSettings();
      },
      (error: unknown) => {
        setClearing(false);
        setClearError(error instanceof Error ? error.message : String(error));
      }
    );
  }, [backend, account, signIn, mediaClient, closeSettings]);

  const handleInstallApp = useCallback(async () => {
    if (!pwaState?.deferredPrompt) return;
    try {
      const result = await pwaState.deferredPrompt.prompt();
      if (result.outcome === 'accepted') {
        setPWA(undefined);
      }
    } catch {
      // prompt failed, ignore
    }
  }, [pwaState, setPWA]);

  useEffect(() => {
    // The app's own version, in its window and its browser tabs alike.
    if (!appAnswers()) return;
    appCommand<string>('plugin:app|version')
      .then((version) => {
        if (version) setAppVersion(version);
      })
      .catch(() => undefined);
  }, []);

  return (
    <Page>
      <PageHeader outlined={false}>
        <Box grow="Yes" gap="200">
          <Box grow="Yes" alignItems="Center" gap="200">
            <Text size="H3" truncate>
              About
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
              <Box gap="400">
                <Box shrink="No">
                  <DiracMark size={60} label={`${displayName} logo`} />
                </Box>
                <Box direction="Column" gap="300">
                  <Box direction="Column" gap="100">
                    {/* On a narrow screen the version goes below the name, whole. */}
                    <Box gap="100" alignItems="End" wrap="Wrap">
                      <Text size="H3">{displayName}</Text>
                      <Text size="T200" style={{ userSelect: 'text', whiteSpace: 'nowrap' }}>
                        <VersionLabel
                          version={appVersion}
                          commit={__APP_COMMIT__}
                          sourceUrl={SOURCE_CODE_URL}
                        />
                      </Text>
                    </Box>
                    <Text>A Matrix chat client.</Text>
                    <Text size="T200">
                      Published by Marduk Institute, LLC.{' '}
                      <a href={PRIVACY_URL} rel="noreferrer noopener" target="_blank">
                        Privacy policy
                      </a>
                      {' · '}
                      <a href={TERMS_URL} rel="noreferrer noopener" target="_blank">
                        Terms of use
                      </a>
                    </Text>
                    <Text size="T200" data-testid="content-source">
                      Messages, rooms and profiles come from the Matrix homeservers you connect to.
                      They are run by others, and their rules apply.
                    </Text>
                  </Box>

                  <Box gap="200" wrap="Wrap">
                    <Button
                      as="a"
                      href={SOURCE_CODE_URL}
                      rel="noreferrer noopener"
                      target="_blank"
                      variant="Secondary"
                      fill="Soft"
                      size="300"
                      radii="300"
                      before={<Icon src={Icons.Code} size="100" filled />}
                    >
                      <Text size="B300">Source Code</Text>
                    </Button>
                    <Button
                      as="a"
                      href={RELEASES_URL}
                      rel="noreferrer noopener"
                      target="_blank"
                      variant="Secondary"
                      fill="Soft"
                      size="300"
                      radii="300"
                      before={<Icon src={Icons.Download} size="100" filled />}
                    >
                      <Text size="B300">Releases</Text>
                    </Button>
                  </Box>
                </Box>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="L400">Options</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  {pwaState?.deferredPrompt && (
                    <SettingTile
                      title="Install App"
                      description="Add Dirac to your home screen for a faster, app-like experience."
                      after={
                        <Button
                          onClick={handleInstallApp}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                          before={<Icon src={Icons.Download} size="100" filled />}
                        >
                          <Text size="B300">Install</Text>
                        </Button>
                      }
                    />
                  )}
                  {updates && (
                    <SettingTile
                      title="Updates"
                      description={
                        updates.byStore
                          ? `The ${updates.byStore} installs the updates of this copy of Dirac.`
                          : 'Dirac also looks for updates by itself while it runs, and asks before it installs one.'
                      }
                      after={
                        <Button
                          onClick={() => chooseUpdates().catch(() => undefined)}
                          disabled={!updates.enabled}
                          variant="Secondary"
                          fill="Soft"
                          size="300"
                          radii="300"
                          outlined
                          data-testid="check-for-updates"
                        >
                          <Text size="B300">{updates.label}</Text>
                        </Button>
                      }
                    />
                  )}
                  {encryptionText && (
                    <SettingTile
                      title="Data on This Device"
                      description={
                        <span data-testid="store-encryption" data-state={encryption?.state}>
                          {encryptionText}
                        </span>
                      }
                    />
                  )}
                  <SettingTile
                    title="Clear Cache & Reload"
                    description="Removes cached rooms, messages and media and loads them again from the server. Your login, encryption keys and unsent messages are kept."
                    after={
                      <Button
                        onClick={handleClearCache}
                        disabled={clearing}
                        variant="Secondary"
                        fill="Soft"
                        size="300"
                        radii="300"
                        outlined
                        before={clearing ? <Spinner size="100" variant="Secondary" /> : undefined}
                      >
                        <Text size="B300">Clear Cache</Text>
                      </Button>
                    }
                  >
                    {clearError && (
                      <Text
                        size="T200"
                        style={{ color: color.Critical.Main }}
                        data-testid="clear-cache-error"
                      >
                        {`Could not clear the cache: ${clearError}`}
                      </Text>
                    )}
                  </SettingTile>
                </SequenceCard>
              </Box>
              <Box direction="Column" gap="100">
                <Text size="L400">Credits</Text>
                <SequenceCard
                  className={SequenceCardStyle}
                  variant="SurfaceVariant"
                  direction="Column"
                  gap="400"
                >
                  <Box
                    as="ul"
                    direction="Column"
                    gap="200"
                    style={{
                      margin: 0,
                      paddingLeft: config.space.S400,
                    }}
                  >
                    <li>
                      <Text size="T300">
                        The web client includes code from{' '}
                        <a
                          href="https://github.com/cinnyapp/cinny"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          Cinny
                        </a>
                        , © Ajay Bura and contributors, licensed under{' '}
                        <a
                          href="https://www.gnu.org/licenses/agpl-3.0.html"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          AGPL-3.0-only
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The{' '}
                        <a
                          href="https://github.com/matrix-org/matrix-rust-sdk"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          matrix-rust-sdk
                        </a>{' '}
                        is ©{' '}
                        <a
                          href="https://matrix.org/foundation"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          The Matrix.org Foundation C.I.C
                        </a>{' '}
                        used under the terms of{' '}
                        <a
                          href="http://www.apache.org/licenses/LICENSE-2.0"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          Apache 2.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The{' '}
                        <a
                          href="https://github.com/matrix-org/matrix-js-sdk"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          matrix-js-sdk
                        </a>{' '}
                        is ©{' '}
                        <a
                          href="https://matrix.org/foundation"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          The Matrix.org Foundation C.I.C
                        </a>{' '}
                        used under the terms of{' '}
                        <a
                          href="http://www.apache.org/licenses/LICENSE-2.0"
                          rel="noreferrer noopener"
                          target="_blank"
                        >
                          Apache 2.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The{' '}
                        <a
                          href="https://github.com/mozilla/twemoji-colr"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          twemoji-colr
                        </a>{' '}
                        font is ©{' '}
                        <a href="https://mozilla.org/" target="_blank" rel="noreferrer noopener">
                          Mozilla Foundation
                        </a>{' '}
                        used under the terms of{' '}
                        <a
                          href="http://www.apache.org/licenses/LICENSE-2.0"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Apache 2.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The{' '}
                        <a
                          href="https://twemoji.twitter.com"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Twemoji
                        </a>{' '}
                        emoji art is ©{' '}
                        <a
                          href="https://twemoji.twitter.com"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Twitter, Inc and other contributors
                        </a>{' '}
                        used under the terms of{' '}
                        <a
                          href="https://creativecommons.org/licenses/by/4.0/"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          CC-BY 4.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The icons are drawn from{' '}
                        <a
                          href="https://phosphoricons.com"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Phosphor Icons
                        </a>
                        , © Phosphor Icons, used under the terms of the{' '}
                        <a
                          href="https://opensource.org/license/mit"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          MIT License
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The{' '}
                        <a
                          href="https://material.io/design/sound/sound-resources.html"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Material sound resources
                        </a>{' '}
                        are ©{' '}
                        <a href="https://google.com" target="_blank" rel="noreferrer noopener">
                          Google
                        </a>{' '}
                        used under the terms of{' '}
                        <a
                          href="https://creativecommons.org/licenses/by/4.0/"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          CC-BY 4.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        The desktop app encrypts its data with{' '}
                        <a
                          href="https://www.zetetic.net/sqlcipher/"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          SQLCipher
                        </a>
                        , © Zetetic, LLC, used under the terms of its{' '}
                        <a
                          href="https://www.zetetic.net/sqlcipher/license/"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          BSD-style license
                        </a>
                        , and{' '}
                        <a href="https://www.openssl.org" target="_blank" rel="noreferrer noopener">
                          OpenSSL
                        </a>
                        , © The OpenSSL Project Authors, used under the terms of{' '}
                        <a
                          href="http://www.apache.org/licenses/LICENSE-2.0"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          Apache 2.0
                        </a>
                        .
                      </Text>
                    </li>
                    <li>
                      <Text size="T300">
                        <a
                          href="https://github.com/catdad-experiments/libheif-js"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          libheif-js
                        </a>{' '}
                        packages{' '}
                        <a
                          href="https://github.com/strukturag/libheif"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          libheif
                        </a>
                        , which is © struktur AG, used under the terms of{' '}
                        <a
                          href="https://www.gnu.org/licenses/lgpl-3.0.html"
                          target="_blank"
                          rel="noreferrer noopener"
                        >
                          LGPL 3.0
                        </a>
                        .
                      </Text>
                    </li>
                  </Box>
                </SequenceCard>
              </Box>
            </Box>
          </PageContent>
        </Scroll>
      </Box>
    </Page>
  );
}
