import React from 'react';
import { Icon, IconSrc, Icons, Text } from 'folds';
import type { AccountSummary, SettingsLock } from '../../../backend/protocol.gen';
import {
  useDeviceKeepsAll,
  useSetting,
  useSettingInfo,
  useSettingsSet,
  type SettingName,
} from '../../state/preferences';
import { Announced } from '../../components/Announced';
import { nameOf } from '../../pages/client/sidebar/AccountRail';
import { PageId, rowOf, settingInfo } from './catalogue';
import { Act, Pick } from './controls';
import { AccountFace } from './faces';
import { useFollow } from './links';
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
    return titles.length > 0 ? `turns ${on ? 'on' : 'off'} “${titles.join('” and “')}”` : undefined;
  };
  const words = [turns(true), turns(false)].filter(Boolean);
  return words.length > 0 ? `Going by them ${words.join(' and ')}.` : undefined;
}

/** Whether this device goes by settings of its own that are not those of the others. */
function Differs({ page }: { page: PageId }) {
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
      text="This device is set up differently from your others."
      note={['It stays as it is until you choose.', less].filter(Boolean).join(' ')}
    >
      <Act tone="Primary" onClick={join}>
        Same as my others
      </Act>
      <Act onClick={keepApart}>Keep this one apart</Act>
    </Said>
  );
}

const PROBLEMS = {
  refused: 'Your homeserver did not take your last change. It counts on this device only.',
  tooLarge: 'This is more than your account can keep. Your last change counts on this device only.',
};

/** Why the homeserver does not have what was changed here. */
function NotTaken({ names, account }: { names: readonly SettingName[]; account?: string }) {
  const first = useSettingInfo(names[0], account).problem;
  const second = useSettingInfo(names[1], account).problem;
  const problem = first ?? second;
  return problem ? <Said icon={Icons.Warning} text={PROBLEMS[problem]} /> : null;
}

/** The storage of this device is full or closed to the app: what is chosen goes with the page. */
export const NOT_KEPT_HERE =
  'This device could not keep your last change. It counts until you close Dirac.';

/**
 * Says so at the page's lower edge: it comes with a press on a row, and must
 * not move that row from under the pointer.
 */
export function NotKeptHere({ page }: { page: PageId }) {
  const keepsAll = useDeviceKeepsAll();
  // The own pack is nothing the device keeps, and has its Save there.
  if (page === 'ownPack') return null;
  return (
    <Announced>
      {!keepsAll && (
        <div className={css.NoticeBelow}>
          <Icon src={Icons.Warning} size="100" />
          <Text size="T300" className={css.NoticeText}>
            {NOT_KEPT_HERE}
          </Text>
        </div>
      )}
    </Announced>
  );
}

const NOTES = {
  carefulAfterReset:
    'After the reset Dirac took the safer choice here. Set again what you want otherwise.',
  nothingFound: 'No earlier choices were found in this account.',
};

/** Something about the encrypted settings that is said once. */
function SaidOnce() {
  const { note, noted } = useSettingsSet('you');
  if (!note) return null;
  return (
    <Said icon={Icons.ShieldLock} text={NOTES[note]}>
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
      {page === 'privacy' && <SaidOnce />}
      {yours && <NotTaken names={PARTS.yours} />}
      {accounts && <NotTaken names={PARTS.accounts} account={who.account} />}
    </>
  );
}

/**
 * What stands over an account's own settings while only this device keeps
 * them: there they are one for all of its accounts.
 */
export const useSharedNote = (accounts: AccountSummary[]): string | undefined => {
  const { state } = useSettingsSet('you');
  return state === 'off' && accounts.length > 1
    ? 'The same for all your accounts on this device.'
    : undefined;
};

/** Beside a section whose settings are encrypted before the account keeps them. */
export function SealedMark({ name, account }: { name: SettingName; account?: string }) {
  return useSettingInfo(name, account).kept === 'encrypted' ? <Mark kind="sealed" /> : null;
}

const LOCKS: Record<SettingsLock, string> = {
  unverified: 'What you chose on your other devices shows once this one is verified.',
  waitingForKeys: 'What you chose on your other devices shows once their keys have arrived.',
  noIdentity: 'Only this device knows your choice until you set up verification.',
  otherIdentity: 'What was chosen before was encrypted with keys your account no longer uses.',
  damaged: 'What your account keeps of this cannot be read.',
  newerDirac: 'A newer Dirac changed this. Update this one to go by it.',
  tooLarge: 'What your account keeps of this is too large to read.',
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
    <Said
      icon={Icons.ShieldLock}
      text={LOCKS[locked]}
      note={careful ? 'Until then Dirac takes the safer choice.' : undefined}
    >
      {VERIFY.includes(locked) && (
        <Act onClick={() => follow({ page: 'devices', at: 'verified', account }, rowOf(name))}>
          Devices
        </Act>
      )}
      {OVERWRITE.includes(locked) && <Act onClick={overwrite}>Use this device’s settings</Act>}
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
    <Section title="Your preferences" note="Appearance, Messages, Media and what notifies you.">
      <Toggle
        s="sync"
        value={state !== 'apart' && state !== 'undecided'}
        note={state === 'apart' ? less : undefined}
        onChange={(on) => (on ? join() : keepApart())}
      />
      {accounts.length > 1 && holder && state !== 'apart' && (
        <Row name="kept-in" title="Kept in" before={<AccountFace who={holder} size={32} />}>
          <Pick
            label="The account your preferences are kept in"
            value={holder.account}
            options={accounts.map((one) => ({
              value: one.account,
              label: nameOf(one),
              note: own.has(one.account) ? 'Has preferences of its own' : undefined,
            }))}
            onChange={(account) => account !== holder.account && follow(account)}
          />
        </Row>
      )}
    </Section>
  );
}
