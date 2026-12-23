import React from 'react';
import { Icon, Icons } from 'folds';
import { useSendTest } from '../useSendTest';
import { useBlockedMentionsKnown } from '../../../hooks/useBlockedMentions';
import { setQuietAccount, useQuietAccounts } from '../../../state/quietAccounts';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import type { PageProps } from '../SettingsPlace';
import { GridLine, LevelGrid } from '../LevelGrid';
import { Act } from '../controls';
import { AccountFace } from '../faces';
import { LineKind, halvesOf, lineLevels, withLine } from '../levels';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Mark, Row, Section, Spot, StateIcon, Toggle } from '../rows';
import { useSetting, useSettingOf } from '../store';
import { Problem, useAct } from '../useAct';
import { useEmailPusher } from '../useEmailPusher';
import { NotifyPermission, useNotifyPermission } from '../useNotifyPermission';
import { KeywordSettings } from './KeywordSettings';
import { OwnRooms } from './OwnRooms';
import { PushState } from './PushState';

const REFUSED: Partial<Record<NotifyPermission, string>> = {
  denied: 'They are turned off for Dirac in the settings of your system or browser.',
  missing: 'This browser has no notifications.',
};

/** What stands in the way of notifications outside of Dirac, with the way past it. */
function Allowed() {
  const { permission, blocked, ask, openSystem } = useNotifyPermission();
  const asking = useAct();
  if (permission === 'granted' && blocked.length === 0) return null;
  let title = 'Notifications do not show';
  let note = REFUSED[permission];
  if (permission === 'ask') {
    title = 'Notifications wait for your permission';
    note = 'Your system or browser asks you once.';
  } else if (permission === 'granted') {
    title = 'Some notifications are turned off';
    note = 'In the settings your system has for Dirac.';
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
      <Row title="Accounts that notify here" />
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
  const several = accounts.length > 1;
  const android = usePlatform() === 'android';
  return (
    <Section title="On this device" mark={<Mark kind="device" words="Not synced" />}>
      <Toggle
        s="notifyHere"
        note={several ? 'For all your accounts.' : undefined}
        value={on}
        onChange={setOn}
      />
      {on && <Allowed />}
      {on && <Toggle s="notifyContent" value={content} onChange={setContent} />}
      {/* Android's sound is a notification's own; elsewhere it plays without one too. */}
      {(on || !android) && <Toggle s="notifySound" value={sound} onChange={setSound} />}
      {several && on && <QuietAccounts accounts={accounts} />}
      {android && on && <PushState who={who} />}
      {android && on && <SendTest />}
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
  const [levels, setLevels] = useSetting('levels', who.account);
  const others = accounts.map((one) => one.account);
  const [all, setOf] = useSettingOf('levels', others);
  const quiet = useBlockedMentionsKnown();
  const several = accounts.length > 1;
  const alike = [...all.values()].every(
    (theirs) => JSON.stringify(theirs) === JSON.stringify(levels)
  );
  return (
    <Section
      title="What notifies you"
      note={several ? `In the rooms of ${nameOf(who)}, on every device.` : 'On every device.'}
    >
      <Spot s="levels">
        <LevelGrid
          lines={LINES.map((line) => ({
            ...line,
            value: lineLevels(levels, line.kind),
            note: halvesOf(levels, line.kind) ?? line.note,
          }))}
          onChange={(line, level) => level && setLevels(withLine(levels, line, level))}
        />
      </Spot>
      <LinkRow
        title="People whose mentions stay quiet"
        note="With the people you have blocked, in Privacy."
        shown={quiet && String(quiet.length)}
        onClick={() => follow({ page: 'privacy', account: who.account, at: 'people' }, 'levels')}
      />
      {several && (
        <Row
          title={alike ? 'All your accounts are set like this' : 'Set all your accounts like this'}
        >
          {alike ? (
            <Icon src={Icons.Check} size="100" />
          ) : (
            <Act onClick={() => others.forEach((one) => setOf(one, levels))}>Copy to all</Act>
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
        <Row s="emailNotify" note="Your homeserver did not say whether it does.">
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
