import React, { useCallback, useEffect, useState } from 'react';
import { Box, Text, Switch, Button, color, Spinner } from 'folds';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { SettingTile } from '../../../components/setting-tile';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { getNotificationState, usePermissionState } from '../../../hooks/usePermission';
import { useEmailNotifications } from '../../../hooks/useEmailNotifications';
import { AsyncStatus, useAsyncCallback } from '../../../hooks/useAsyncCallback';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { clientDisplayName, useClientConfig } from '../../../hooks/useClientConfig';
import { shellNotificationPermission, shellNotifications } from '../../../utils/desktop';
import { androidNotifications } from '../../../utils/androidNotifications';
import { AndroidSystemNotification } from './AndroidSystemNotification';

function EmailNotification() {
  const command = useCommand();
  const clientConfig = useClientConfig();
  const displayName = clientDisplayName(clientConfig);
  const { result, pending, failed, refresh } = useEmailNotifications();

  const [setState, setEnable] = useAsyncCallback(
    useCallback(
      async (email: string, enable: boolean) => {
        const setPusher = (body: Record<string, unknown>) =>
          command('raw.request', {
            method: 'POST',
            path: '/_matrix/client/v3/pushers/set',
            body: body as never,
          });
        await setPusher({
          pushkey: email,
          app_id: 'm.email',
          kind: enable ? 'email' : null,
          ...(enable && {
            app_display_name: 'Email Notifications',
            device_display_name: email,
            lang: 'en',
            data: { brand: displayName },
            append: true,
          }),
        });
        await refresh().catch(() => undefined);
      },
      [command, displayName, refresh]
    )
  );
  const saving = setState.status === AsyncStatus.Loading;

  const handleChange = (value: boolean) => {
    if (result?.email) setEnable(result.email, value).catch(() => undefined);
  };

  return (
    <SettingTile
      title="Email Notification"
      description={
        <>
          {result && !result.email && (
            <Text as="span" style={{ color: color.Critical.Main }} size="T200">
              Your account does not have any email attached.
            </Text>
          )}
          {result && result.email && <>Send notification to your email. {`("${result.email}")`}</>}
          {!result && 'Send notification to your email.'}
          {(failed || setState.status === AsyncStatus.Error) && (
            <Text as="span" role="status" style={{ color: color.Critical.Main }} size="T200">
              {failed
                ? ' Could not load email notifications.'
                : ' Could not update email notifications.'}
            </Text>
          )}
        </>
      }
      after={
        <>
          {result?.email && (
            <Switch
              aria-label="Email Notification"
              disabled={saving || pending}
              value={result.enabled}
              onChange={handleChange}
            />
          )}
          {!result && pending && <Spinner variant="Secondary" />}
        </>
      }
    />
  );
}

/**
 * What the system says to the notifications the desktop app shows itself,
 * looked at again when the user comes back, from System Settings perhaps.
 * The switch stays usable while the user has not answered.
 */
function useShellPermission(): 'granted' | 'denied' {
  const [denied, setDenied] = useState(false);
  useEffect(() => {
    if (!shellNotifications()) return undefined;
    const look = () =>
      shellNotificationPermission().then(
        (permission) => setDenied(permission === 'denied'),
        () => undefined
      );
    look();
    window.addEventListener('focus', look);
    return () => window.removeEventListener('focus', look);
  }, []);
  return denied ? 'denied' : 'granted';
}

const blockedText = () => {
  if (shellNotifications()) {
    return /Windows/.test(navigator.userAgent)
      ? 'Notifications are turned off for Dirac. Turn them on in Windows Settings, under System, then Notifications.'
      : 'Notifications are turned off for Dirac. Allow them in System Settings, under Notifications.';
  }
  return 'Notification' in window
    ? 'Notification permission is blocked. Please allow notification permission from browser address bar.'
    : 'Notifications are not supported by the system.';
};

export function SystemNotification() {
  const account = useAccount();
  const signIn = useSignIn();
  const browserPermission = usePermissionState('notifications', getNotificationState());
  // The desktop app shows notifications itself, without the page's
  // permission.
  const shellPermission = useShellPermission();
  const notifPermission = shellNotifications() ? shellPermission : browserPermission;
  const [showNotifications, setShowNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [showContent, setShowContent] = useSetting(settingsAtom, 'showNotificationContent');
  const [isNotificationSounds, setIsNotificationSounds] = useSetting(
    settingsAtom,
    'isNotificationSounds'
  );

  const requestNotificationPermission = () => {
    window.Notification.requestPermission();
  };

  // The Android app notifies natively, with Android's permission.
  if (androidNotifications()) {
    return (
      <Box direction="Column" gap="100">
        <AndroidSystemNotification />
        <SequenceCard
          className={SequenceCardStyle}
          variant="SurfaceVariant"
          direction="Column"
          gap="400"
        >
          <EmailNotification key={JSON.stringify([account, signIn])} />
        </SequenceCard>
      </Box>
    );
  }

  return (
    <Box direction="Column" gap="100">
      <Text size="L400">System</Text>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Desktop Notifications"
          description={
            notifPermission === 'denied' ? (
              <Text as="span" style={{ color: color.Critical.Main }} size="T200">
                {blockedText()}
              </Text>
            ) : (
              <span>Show desktop notifications when message arrive.</span>
            )
          }
          after={
            notifPermission === 'prompt' ? (
              <Button size="300" radii="300" onClick={requestNotificationPermission}>
                <Text size="B300">Enable</Text>
              </Button>
            ) : (
              <Switch
                disabled={notifPermission !== 'granted'}
                value={showNotifications}
                onChange={setShowNotifications}
              />
            )
          }
        />
        <SettingTile
          title="Show Message Content"
          description="Show what a message says. When off, a notification names only the chat and the sender."
          after={
            <Switch
              aria-label="Show Message Content"
              disabled={!showNotifications}
              value={showContent}
              onChange={setShowContent}
            />
          }
        />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <SettingTile
          title="Notification Sound"
          description="Play sound when new message arrive."
          after={<Switch value={isNotificationSounds} onChange={setIsNotificationSounds} />}
        />
      </SequenceCard>
      <SequenceCard
        className={SequenceCardStyle}
        variant="SurfaceVariant"
        direction="Column"
        gap="400"
      >
        <EmailNotification key={JSON.stringify([account, signIn])} />
      </SequenceCard>
    </Box>
  );
}
