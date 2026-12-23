import React, { useEffect, useRef, useState } from 'react';
import { Icon, Icons } from 'folds';
import { useAtomValue } from 'jotai';
import { useSendTest } from '../useSendTest';
import { notifier } from '../../../host/ways';
import { useBlockedMentionsKnown } from '../../../hooks/useBlockedMentions';
import { NOT_KEPT_WORDS, notifierSettingsKeptAtom } from '../../../state/notifierSettingsKept';
import { isQuietForNow, setQuietAccount, useQuietAccounts } from '../../../state/quietAccounts';
import { isMacOS } from '../../../utils/user-agent';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import type { PageProps } from '../SettingsPlace';
import { NOT_KEPT_HERE, useSharedNote } from '../Kept';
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
  if (permission === 'missing') return 'This browser has no notifications.';
  if (permission !== 'denied') return undefined;
  const who = notifier();
  if (who === 'page') return "They are turned off for Dirac in your browser's settings.";
  if (who === 'android') return "They are turned off for Dirac in Android's settings.";
  return isMacOS()
    ? 'Allow them in System Settings, under Notifications.'
    : 'Turn them on in Windows Settings, under System, then Notifications.';
};

/** What stands in the way of notifications outside of Dirac, with the way past it. */
function Allowed() {
  const { permission, blocked, ask, openSystem } = useNotifyPermission();
  const asking = useAct();
  const off = blocked.flatMap((channel) => ANDROID_KINDS[channel] ?? []);
  if (permission === 'granted' && off.length === 0) return null;
  let title = 'Notifications do not show';
  let note = refusal(permission);
  if (permission === 'ask') {
    title = 'Notifications wait for your permission';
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
      <Row title="Accounts that notify here" />
      {accounts.map((one) => (
        <Toggle
          key={one.account}
          title={nameOf(one)}
          note={one.account}
          before={<AccountFace who={one} size={32} />}
          value={!quiet.has(one.account)}
          onChange={(notifies) => setQuietAccount(one.account, !notifies)}
          under={
            quiet.has(one.account) &&
            isQuietForNow(one.account) && <Problem>{NOT_KEPT_HERE}</Problem>
          }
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
  const android = usePlatform() === 'android';
  return (
    <Section title="On this device" mark={<Mark kind="device" words="Not synced" />}>
      <Toggle s="notifyHere" value={on} onChange={setOn} />
      {on && <Allowed />}
      {on && (
        <Toggle
          s="notifyContent"
          value={content}
          onChange={setContent}
          under={!kept && <Problem>{NOT_KEPT_WORDS}</Problem>}
        />
      )}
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
  const [levels, change] = useLevels(who.account);
  const others = accounts.map((one) => one.account);
  const all = useLevelsOf(others);
  const quiet = useBlockedMentionsKnown();
  const shared = useSharedNote(accounts);
  const several = accounts.length > 1 && !shared;
  const alike = [...all.values()].every(
    (theirs) => JSON.stringify(theirs) === JSON.stringify(levels)
  );
  return (
    <Section title="What notifies you" note={shared}>
      <Spot s="levels">
        <LevelGrid
          lines={LINES.map((line) => ({
            ...line,
            value: lineLevels(levels, line.kind),
            note: halvesOf(levels, line.kind) ?? line.note,
          }))}
          onChange={(line, level) => level && change(withLine(levels, line, level))}
        />
      </Spot>
      <LinkRow
        title="People whose mentions stay quiet"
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
  const [again, setAgain] = useState(false);
  const place = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!known || !again) return;
    setAgain(false);
    // The button pressed is gone: the keyboard goes on from the switch.
    if (document.activeElement !== document.body) return;
    place.current?.querySelector<HTMLElement>('[role="switch"]')?.focus({ preventScroll: true });
  }, [known, again]);
  const unanswered = failed || again;
  return (
    <Section title="Email">
      <div ref={place}>
        {known ? (
          <Toggle
            s="emailNotify"
            note={email ? `To ${email}.` : 'This account has no email address.'}
            value={on}
            disabled={!email || setting.busy}
            onChange={(next) => setting.run(() => set(next))}
            under={setting.problem && <Problem>{setting.problem}</Problem>}
          />
        ) : (
          // A switch would say that it does not.
          <Row
            s="emailNotify"
            note={unanswered ? 'Your homeserver did not say whether it does.' : undefined}
          >
            {unanswered && (
              <Act
                icon={Icons.Reload}
                label="Ask the homeserver again"
                busy={!failed}
                onClick={() => {
                  setAgain(true);
                  refresh();
                }}
              >
                Try again
              </Act>
            )}
          </Row>
        )}
      </div>
    </Section>
  );
}

/** What notifies one account, and whether this device tells. */
export function NotificationsPage({ who, accounts }: PageProps) {
  return (
    <>
      <HereSection who={who} accounts={accounts} />
      <LevelsSection who={who} accounts={accounts} />
      <KeywordSettings who={who} accounts={accounts} />
      <OwnRooms who={who} />
      <EmailSection />
    </>
  );
}
