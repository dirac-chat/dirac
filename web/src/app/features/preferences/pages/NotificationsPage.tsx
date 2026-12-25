import React from 'react';
import { Icon, Icons } from 'folds';
import { useAtomValue } from 'jotai';
import { useSendTest } from '../useSendTest';
import { notifier } from '../../../host/ways';
import { useBlockedMentionsKnown } from '../../../hooks/useBlockedMentions';
import { NOT_KEPT_WORDS, notifierSettingsKeptAtom } from '../../../state/notifierSettingsKept';
import { setQuietAccount, useQuietAccounts } from '../../../state/quietAccounts';
import { isMacOS, isWindows } from '../../../utils/user-agent';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import type { PageProps } from '../SettingsPlace';
import { GridLine, LevelGrid } from '../LevelGrid';
import { Act } from '../controls';
import { AccountFace } from '../faces';
import { LineKind, halvesOf, lineLevels, withLine } from '../levels';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Mark, Row, Section, Spot, StateIcon, Toggle } from '../rows';
import { useSetting } from '../../../state/preferences';
import { setLevels, useLevels, useLevelsOf } from '../store';
import { Problem, useAct } from '../useAct';
import { useEmailPusher } from '../useEmailPusher';
import { NotifyPermission, useNotifyPermission } from '../useNotifyPermission';
import { KeywordSettings } from './KeywordSettings';
import { OwnRooms } from './OwnRooms';
import { PushState } from './PushState';

/** Android's names for the kinds of notifications it lets the user turn off, by their channels. */
const ANDROID_KINDS: Record<string, string> = {
  messages_direct: 'Direct messages',
  messages_mentions: 'Mentions and keywords',
  messages_rooms: 'Rooms',
  messages_silent: 'Silent messages',
  invitations: 'Invitations',
  sign_ins: 'New sign-ins',
  calls: 'Calls',
};

const refusal = (permission: NotifyPermission): string | undefined => {
  if (permission === 'missing') return 'This browser doesn’t support notifications.';
  if (permission !== 'denied') return undefined;
  const who = notifier();
  if (who === 'page') return "They are turned off for Dirac in your browser's settings.";
  if (who === 'android') return "They are turned off for Dirac in Android's settings.";
  if (who === 'ios') return 'Turn on notifications for Dirac in Settings.';
  if (isMacOS()) return 'Allow them in System Settings, under Notifications.';
  return isWindows()
    ? 'Turn them on in Windows Settings, under System, then Notifications.'
    : "They are turned off for Dirac in your system's settings.";
};

/** What stands in the way of notifications outside of Dirac, with the way past it. */
function Allowed({ allowed }: { allowed: ReturnType<typeof useNotifyPermission> }) {
  const { permission, blocked, ask, openSystem } = allowed;
  const asking = useAct();
  const off = blocked.flatMap((channel) => ANDROID_KINDS[channel] ?? []);
  if (permission === 'granted' && off.length === 0) return null;
  let title = 'Notifications are unavailable';
  let note = refusal(permission);
  if (permission === 'ask') {
    title = 'Allow Dirac to send notifications';
  } else if (permission === 'granted') {
    title = 'Some notifications are turned off';
    note = `In Android's settings: ${off.join(', ')}.`;
  }
  return (
    <Row
      before={<StateIcon good={false} />}
      title={title}
      note={note}
      under={asking.problem && <Problem>{asking.problem}</Problem>}
    >
      {permission === 'ask' && (
        <Act busy={asking.busy} tone="Primary" onClick={() => asking.run(ask)}>
          Allow
        </Act>
      )}
      {permission !== 'ask' && openSystem && (
        <Act busy={asking.busy} onClick={() => asking.run(openSystem)}>
          Open settings
        </Act>
      )}
    </Row>
  );
}

/** Which of the accounts here notify on this device. */
function QuietAccounts({ accounts }: Pick<PageProps, 'accounts'>) {
  const quiet = useQuietAccounts(accounts.map((one) => one.account));
  return (
    <Spot s="notifyAccount">
      <Row title="Accounts with notifications on this device" />
      {accounts.map((one) => (
        <Toggle
          key={one.account}
          title={nameOf(one)}
          note={one.account}
          before={<AccountFace who={one} size={32} />}
          value={!quiet.has(one.account)}
          onChange={(notifies) => setQuietAccount(one.account, !notifies)}
        />
      ))}
    </Spot>
  );
}

function SendTest() {
  const { sending, send } = useSendTest();
  return (
    <Row s="notifyTest" under={sending.problem && <Problem>{sending.problem}</Problem>}>
      <Act icon={Icons.Bell} busy={sending.busy} label="Send a test notification" onClick={send}>
        Send
      </Act>
    </Row>
  );
}

function HereSection({ who, accounts }: PageProps) {
  const [on, setOn] = useSetting('notifyHere');
  const [content, setContent] = useSetting('notifyContent');
  const [sound, setSound] = useSetting('notifySound');
  const kept = useAtomValue(notifierSettingsKeptAtom);
  const several = accounts.length > 1;
  const allowed = useNotifyPermission();
  const platform = usePlatform();
  // The system shows the app's notifications, also while the page does not run.
  const phone = platform === 'android' || platform === 'ios';
  return (
    <Section title="On this device" mark={<Mark kind="device" words="Not synced" />}>
      <Toggle s="notifyHere" value={on} onChange={setOn} />
      {on && <Allowed allowed={allowed} />}
      {/* On iOS a notification never says what a message does. */}
      {on && platform !== 'ios' && (
        <Toggle
          s="notifyContent"
          value={content}
          onChange={setContent}
          under={!kept && <Problem>{NOT_KEPT_WORDS}</Problem>}
        />
      )}
      {/* A phone's sound is a notification's own; elsewhere it plays without one too. */}
      {(on || !phone) && <Toggle s="notifySound" value={sound} onChange={setSound} />}
      {several && on && <QuietAccounts accounts={accounts} />}
      {phone && on && <PushState who={who} noPushService={allowed.noPushService} />}
      {phone && on && <SendTest />}
    </Section>
  );
}

const LINES: Omit<GridLine<LineKind>, 'value'>[] = [
  { group: 'Any message in', kind: 'dm', name: 'Direct messages' },
  { group: 'Any message in', kind: 'room', name: 'Rooms' },
  { group: 'A message with', kind: 'mention', name: 'A mention of you' },
  {
    group: 'A message with',
    kind: 'name',
    name: 'Your name',
    note: 'Written out, without a mention',
  },
  { group: 'A message with', kind: 'atRoom', name: '@room' },
  { group: 'A message with', kind: 'keyword', name: 'One of your keywords' },
];

function LevelsSection({ who, accounts }: PageProps) {
  const follow = useFollow();
  const [levels, change] = useLevels(who.account);
  const others = accounts.map((one) => one.account);
  const all = useLevelsOf(others);
  const quiet = useBlockedMentionsKnown();
  const several = accounts.length > 1;
  const alike = [...all.values()].every(
    (theirs) => JSON.stringify(theirs) === JSON.stringify(levels)
  );
  return (
    <Section title="What notifies you">
      <Spot s="levels">
        <LevelGrid
          lines={LINES.map((line) => ({
            ...line,
            value: lineLevels(levels, line.kind),
            note: halvesOf(levels, line.kind) ?? line.note,
          }))}
          onChange={(line, level) => change(withLine(levels, line, level))}
        />
      </Spot>
      <LinkRow
        title="People whose mentions stay quiet"
        shown={quiet && String(quiet.length)}
        onClick={() => follow({ page: 'privacy', account: who.account, at: 'people' }, 'levels')}
      />
      {several && (
        <Row
          title={
            alike
              ? 'All accounts use these notification levels'
              : 'Use these notification levels for all accounts'
          }
        >
          {alike ? (
            <Icon src={Icons.Check} size="100" />
          ) : (
            <Act onClick={() => others.forEach((one) => setLevels(one, levels))}>Copy to all</Act>
          )}
        </Row>
      )}
    </Section>
  );
}

function EmailSection() {
  const { known, failed, email, on, set, refresh } = useEmailPusher();
  const setting = useAct();
  let note: string | undefined;
  if (known) note = email ? `To ${email}.` : 'This account has no email address.';
  if (!known && failed) {
    return (
      <Section title="Email">
        <Row s="emailNotify" note="Couldn’t check whether this account has an email address.">
          <Act icon={Icons.Reload} label="Ask the homeserver again" onClick={refresh}>
            Try again
          </Act>
        </Row>
      </Section>
    );
  }
  return (
    <Section title="Email">
      <Toggle
        s="emailNotify"
        note={note}
        value={on}
        disabled={!email || setting.busy}
        onChange={(next) => setting.run(() => set(next))}
        under={setting.problem && <Problem>{setting.problem}</Problem>}
      />
    </Section>
  );
}

/** What notifies one account, and whether this device tells. */
export function NotificationsPage({ who, accounts }: PageProps) {
  return (
    <>
      <HereSection who={who} accounts={accounts} />
      <LevelsSection who={who} accounts={accounts} />
      <KeywordSettings who={who} />
      <OwnRooms who={who} />
      <EmailSection />
    </>
  );
}
