import React from 'react';
import { Icon, IconSrc, Icons, Text } from 'folds';
import type { AccountSummary, SettingsLock } from '../../../backend/protocol.gen';
import {
  useSetting,
  useSettingInfo,
  useSettingsSet,
  type SettingName,
} from '../../state/preferences';
import { nameOf } from '../../pages/client/sidebar/AccountRail';
import { PageId, rowOf, settingInfo } from './catalogue';
import { Act, Pick } from './controls';
import { AccountFace } from './faces';
import { useFollow } from './links';
import { usePlatform } from './platform';
import { Mark, Row, Section, Toggle } from './rows';
import * as css from './rows.css';

/** One setting of each part an account keeps, to ask about the whole part. */
const PARTS = {
  yours: ['theme', 'askBeforeLinks'],
  accounts: ['levels.dm', 'activity'],
} as const satisfies Record<string, readonly SettingName[]>;

function Said({
  icon,
  text,
  note,
  children,
}: {
  icon: IconSrc;
  text: string;
  note?: string;
  children?: React.ReactNode;
}) {
  return (
    <div className={css.NoticeWithActs}>
      <Icon src={icon} size="100" />
      <div className={css.NoticeWords}>
        <Text size="T300">{text}</Text>
        {note && (
          <Text size="T200" priority="300">
            {note}
          </Text>
        )}
      </div>
      {children && <div className={css.NoticeActs}>{children}</div>}
    </div>
  );
}

const titleOf = (name: SettingName): string | undefined => {
  const row = rowOf(name);
  return row && settingInfo(row).title;
};

/**
 * What going by the other devices makes less careful, for the user to know
 * before pressing: such a setting has two sides, and the account's is the other.
 */
function useLessCareful(names: readonly SettingName[]): string | undefined {
  // The one that is careful while it is on.
  const asks = useSetting('askBeforeLinks')[0];
  const turns = (on: boolean) => {
    const titles = names
      .filter((name) => (name === 'askBeforeLinks' && asks) !== on)
      .map(titleOf)
      .filter(Boolean);
    return titles.length > 0 ? `turn ${on ? 'on' : 'off'} “${titles.join('” and “')}”` : undefined;
  };
  const words = [turns(true), turns(false)].filter(Boolean);
  // The sentence ends inside the last quotation marks.
  return words.length > 0 ? `Syncing will ${words.join(' and ')}`.replace(/”$/, '.”') : undefined;
}

/** Said on a Dirac server alone: its browsers are devices of their own that share one backend. */
const ONE_SET_OF_ALERTS =
  'Whenever you open Dirac or change notification settings, this browser’s levels and keywords apply to alerts and unread counts in all your browsers on this server, even with “Keep separate.”';

/** Whether this device goes by settings of its own that are not those of the others. */
function Differs({ page }: { page: PageId }) {
  const platform = usePlatform();
  const { state, differs, lessCareful, join, keepApart } = useSettingsSet('you');
  const less = useLessCareful(lessCareful);
  const here =
    page === 'app' ||
    differs.some((name) => {
      const row = rowOf(name);
      return row && settingInfo(row).page === page;
    });
  if (state !== 'undecided' || !here) return null;
  return (
    <Said
      icon={Icons.Monitor}
      text="Which preferences should this device use?"
      note={[
        'Your choice applies to all accounts on this device. Until then, your settings stay as they are.',
        platform === 'server' && ONE_SET_OF_ALERTS,
        less,
      ]
        .filter(Boolean)
        .join(' ')}
    >
      <Act tone="Primary" onClick={join}>
        Use synced settings
      </Act>
      <Act onClick={keepApart}>Keep separate</Act>
    </Said>
  );
}

const PROBLEMS = {
  refused: 'Your homeserver couldn’t save your changes. They apply only on this device for now.',
  tooLarge: 'Your settings are too large to sync. Your changes apply only on this device.',
};

/** Why the homeserver does not have what was changed here. */
function NotTaken({ names, account }: { names: readonly SettingName[]; account?: string }) {
  const first = useSettingInfo(names[0], account).problem;
  const second = useSettingInfo(names[1], account).problem;
  const problem = first ?? second;
  return problem ? <Said icon={Icons.Warning} text={PROBLEMS[problem]} /> : null;
}

const NOTES = {
  carefulAfterReset:
    'After the reset, Dirac used more private defaults for settings it couldn’t recover. Review your privacy settings.',
  nothingFound: 'Dirac found no encrypted settings for this account. Review your privacy settings.',
  startedOver:
    'Dirac couldn’t read this device’s settings, so it used the settings saved in your account.',
};

/** Something that is said once: of the encrypted settings on Privacy, else on every page. */
function SaidOnce({ page }: { page: PageId }) {
  const { note, noted } = useSettingsSet('you');
  if (!note || (page !== 'privacy' && note !== 'startedOver')) return null;
  return (
    <Said icon={note === 'startedOver' ? Icons.Warning : Icons.ShieldLock} text={NOTES[note]}>
      <Act onClick={noted}>OK</Act>
    </Said>
  );
}

/** What is to be said about where a page's settings are kept, above them. */
export function PageNotices({ page, who }: { page: PageId; who: AccountSummary }) {
  const yours = page === 'appearance' || page === 'messages' || page === 'media';
  const accounts = page === 'notifications' || page === 'privacy';
  return (
    <>
      <Differs page={page} />
      <SaidOnce page={page} />
      {yours && <NotTaken names={PARTS.yours} />}
      {accounts && <NotTaken names={PARTS.accounts} account={who.account} />}
    </>
  );
}

/** Beside a section whose settings are encrypted before the account keeps them. */
export function SealedMark({ name, account }: { name: SettingName; account?: string }) {
  return useSettingInfo(name, account).kept === 'encrypted' ? <Mark kind="sealed" /> : null;
}

const LOCKS: Record<SettingsLock, string> = {
  unverified: 'Verify this device to sync encrypted settings.',
  waitingForKeys: 'This device is waiting for the keys to your encrypted settings.',
  noIdentity: 'Set up verification to sync encrypted settings.',
  otherIdentity: 'This device’s keys can’t open the settings saved in your account.',
  damaged:
    'Dirac can’t read the saved settings. Replacing them may erase choices made on other devices.',
  newerDirac:
    'Update Dirac to read the saved settings. Replacing them may erase choices made on other devices.',
  tooLarge:
    'The saved settings are too large to open. Replacing them may erase choices made on other devices.',
};
/** What holds while a private setting is on its careful side. */
const CAREFUL: { [K in SettingName]?: string } = {
  askBeforeLinks: 'For now, Dirac asks before opening links.',
  activity: 'For now, typing indicators and read receipts are off.',
};
/** Those that verifying this device, or the account, ends. */
const VERIFY: SettingsLock[] = ['unverified', 'waitingForKeys', 'noIdentity'];
/** Those that nothing but writing over it ends. */
const OVERWRITE: SettingsLock[] = ['damaged', 'newerDirac', 'tooLarge'];

/** Why this device does not go by what the account has encrypted, and the way out. */
export function WhyLocked({ name, account }: { name: SettingName; account?: string }) {
  const { locked, careful } = useSettingInfo(name, account);
  const { overwrite } = useSettingsSet(account ?? 'you');
  const follow = useFollow();
  if (!locked) return null;
  return (
    <Said icon={Icons.ShieldLock} text={LOCKS[locked]} note={careful ? CAREFUL[name] : undefined}>
      {VERIFY.includes(locked) && (
        <Act onClick={() => follow({ page: 'devices', at: 'verified', account }, rowOf(name))}>
          View devices
        </Act>
      )}
      {OVERWRITE.includes(locked) && <Act onClick={overwrite}>Replace saved settings</Act>}
    </Said>
  );
}

/** Whether this device goes by the settings of the user's others, and which account has them. */
export function YourPreferences({ accounts }: { accounts: AccountSummary[] }) {
  const { state, keptIn, others, lessCareful, join, keepApart, follow } = useSettingsSet('you');
  const less = useLessCareful(lessCareful);
  if (state === 'off') return null;
  const holder = accounts.find((one) => one.account === keptIn);
  const own = new Set(others.map((one) => one.account));
  return (
    <Section
      title="Your preferences"
      note="Your homeserver can read synced settings like your theme and notification levels. Only your verified devices can read encrypted settings like your keywords and read receipt preferences. Zoom, time zone and notification sounds stay on this device."
    >
      <Toggle
        s="sync"
        value={state !== 'apart' && state !== 'undecided'}
        note={state === 'apart' ? less : undefined}
        onChange={(on) => (on ? join() : keepApart())}
      />
      {accounts.length > 1 && holder && state !== 'apart' && (
        <Row
          name="kept-in"
          title="Account for shared preferences"
          before={<AccountFace who={holder} size={32} />}
        >
          <Pick
            label="Choose the account for shared preferences like theme and layout"
            value={holder.account}
            options={accounts.map((one) => ({
              value: one.account,
              label: nameOf(one),
              note: own.has(one.account) ? 'Has different preferences' : undefined,
            }))}
            onChange={(account) => account !== holder.account && follow(account)}
          />
        </Row>
      )}
    </Section>
  );
}
