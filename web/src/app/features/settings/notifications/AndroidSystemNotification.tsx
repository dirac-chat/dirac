import React, { useCallback, useEffect, useState } from 'react';
import { useAtomValue } from 'jotai';
import { Box, Button, Text, color } from 'folds';
import { SettingTile, SettingSwitch } from '../../../components/setting-tile';
import { SequenceCard } from '../../../components/sequence-card';
import { SequenceCardStyle } from '../styles.css';
import { useSetting } from '../../../state/hooks/settings';
import { settingsAtom } from '../../../state/settings';
import { useStreamItems, useStreamStatus, useStreamValue } from '../../../../backend/hooks';
import { AccountSummary } from '../../../../backend/protocol.gen';
import { pushStateWords } from './pushStateWords';
import { NOT_KEPT_WORDS, notifierSettingsKeptAtom } from '../../../state/notifierSettingsKept';
import {
  AndroidNotificationState,
  androidNotificationState,
  openAndroidNotificationSettings,
  requestAndroidNotificationPermission,
  sendTestNotification,
} from '../../../utils/androidNotifications';

/** The names Android's settings show for Dirac's channels. */
const CHANNEL_NAMES: Record<string, string> = {
  messages_direct: 'Direct messages',
  messages_mentions: 'Mentions and keywords',
  messages_rooms: 'Rooms',
  messages_silent: 'Silent messages',
  invitations: 'Invitations',
};

const TEST_WORDS = {
  ready: 'Shows a notification now, as a direct message would.',
  sent: 'Sent. It shows as a direct message would.',
  failed: 'Android did not take it: check that notifications are allowed.',
};

const failed = (error: unknown) => {
  // eslint-disable-next-line no-console
  console.error('could not reach the app notifications:', error);
};

/** What Android lets Dirac show, read again whenever the user comes back to the page. */
const useAndroidNotificationState = () => {
  const [state, setState] = useState<AndroidNotificationState>();
  const refresh = useCallback(() => {
    androidNotificationState().then(setState, failed);
  }, []);
  useEffect(() => {
    refresh();
    const visible = () => {
      if (document.visibilityState === 'visible') refresh();
    };
    document.addEventListener('visibilitychange', visible);
    window.addEventListener('focus', refresh);
    return () => {
      document.removeEventListener('visibilitychange', visible);
      window.removeEventListener('focus', refresh);
    };
  }, [refresh]);
  return [state, refresh] as const;
};

function PushState({ summary }: { summary: AccountSummary }) {
  const push = useStreamValue('push', {}, summary.account);
  const status = useStreamStatus('push', {}, summary.account);
  // Not known (yet, or on this build): nothing is said.
  if (!push || status === 'ended') return null;
  const name = summary.displayName || summary.userId || summary.account;
  const words = pushStateWords(push.pusher, push.error);
  const description = words.problem ? (
    <Text as="span" style={{ color: color.Critical.Main }} size="T200">
      {words.text}
    </Text>
  ) : (
    words.text
  );
  return <SettingTile title={name} description={description} />;
}

/** Whether each signed-in account gets its notifications while the app is closed. */
function PushStates() {
  const accounts = useStreamItems('accounts', {}, undefined);
  const signedIn = accounts.filter((summary) => summary.phase === 'ready' && !summary.cleaning);
  if (signedIn.length === 0) return null;
  return (
    <>
      {signedIn.map((summary) => (
        <PushState key={summary.account} summary={summary} />
      ))}
    </>
  );
}

/**
 * The Android app's notifications: Android's permission and switches, the
 * device's own switches, and whether each account is told while the app is
 * closed.
 */
export function AndroidSystemNotification() {
  const [state, refresh] = useAndroidNotificationState();
  const [showNotifications, setShowNotifications] = useSetting(settingsAtom, 'showNotifications');
  const [showContent, setShowContent] = useSetting(settingsAtom, 'showNotificationContent');
  const [isNotificationSounds, setIsNotificationSounds] = useSetting(
    settingsAtom,
    'isNotificationSounds'
  );
  const [tested, setTested] = useState<'sent' | 'failed'>();
  const kept = useAtomValue(notifierSettingsKeptAtom);

  const allowed = state?.permission === 'granted' && state.enabled;
  const askable = state?.permission === 'prompt' || state?.permission === 'prompt-with-rationale';
  const blocked = (state?.blocked ?? [])
    .map((id) => CHANNEL_NAMES[id])
    .filter((name): name is string => !!name);

  const ask = () => {
    requestAndroidNotificationPermission().then(refresh, failed);
  };
  const openSettings = () => {
    openAndroidNotificationSettings().catch(failed);
  };
  const test = () => {
    sendTestNotification().then(
      () => setTested('sent'),
      (error) => {
        failed(error);
        setTested('failed');
      }
    );
  };

  let description: React.ReactNode = 'Show notifications for new messages and invitations.';
  if (state && askable) {
    description = 'Dirac needs your permission to show notifications.';
  } else if (state && !allowed) {
    description = (
      <Text as="span" style={{ color: color.Critical.Main }} size="T200">
        Notifications for Dirac are turned off in Android&apos;s settings.
      </Text>
    );
  } else if (blocked.length > 0) {
    description = (
      <>
        <span>Show notifications for new messages and invitations. </span>
        <Text as="span" style={{ color: color.Critical.Main }} size="T200">
          {`Turned off in Android's settings: ${blocked.join(', ')}.`}
        </Text>
      </>
    );
  }

  let after: React.ReactNode = (
    <SettingSwitch value={showNotifications} onChange={setShowNotifications} />
  );
  if (state && askable) {
    after = (
      <Button size="300" radii="300" onClick={ask}>
        <Text size="B300">Allow</Text>
      </Button>
    );
  } else if (state && (!allowed || blocked.length > 0)) {
    after = (
      <Button size="300" radii="300" variant="Secondary" fill="Soft" onClick={openSettings}>
        <Text size="B300">Open Settings</Text>
      </Button>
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
        <SettingTile title="Notifications" description={description} after={after} />
        <SettingTile
          title="Show Message Content"
          description={
            kept ? (
              "Show what a message says. The lock screen shows only the room's name."
            ) : (
              <Text as="span" style={{ color: color.Critical.Main }} size="T200">
                {NOT_KEPT_WORDS}
              </Text>
            )
          }
          after={
            <SettingSwitch
              disabled={!showNotifications}
              value={showContent}
              onChange={setShowContent}
            />
          }
        />
        <SettingTile
          title="Notification Sound"
          description="Play a sound when a message arrives. Android's settings tune each kind of notification."
          after={<SettingSwitch value={isNotificationSounds} onChange={setIsNotificationSounds} />}
        />
        <SettingTile
          title="Test Notification"
          description={TEST_WORDS[tested ?? 'ready']}
          after={
            <Button
              size="300"
              radii="300"
              variant="Secondary"
              fill="Soft"
              onClick={test}
              aria-label="Send a test notification"
            >
              <Text size="B300">Send</Text>
            </Button>
          }
        />
        <PushStates />
      </SequenceCard>
    </Box>
  );
}
