import React, { useEffect, useState } from 'react';
import { Icon, IconButton, Icons } from 'folds';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useSignIn } from '../../../../backend/hooks';
import { useAppBackend } from '../../../components/BackendLoader';
import { LogoutDialog } from '../../../components/LogoutDialog';
import { DrawerOrModal } from '../../../components/drawer/DrawerOrModal';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { useRefreshProfile } from '../../../hooks/useProfile';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import { anyUnsent } from '../../../utils/anyUnsent';
import { copyToClipboard } from '../../../utils/dom';
import { getMxIdLocalPart } from '../../../utils/matrix';
import type { PageProps } from '../SettingsPlace';
import { maySetBanner } from '../../places/profileBanner';
import { DeleteAccount } from '../account/DeleteAccount';
import { BannerRow } from '../banner/BannerRow';
import { EditableProvider } from '../editable';
import { useAllowed } from '../homeserver';
import { PictureRow } from '../PictureRow';
import { Act, PlainValue, TextValue } from '../controls';
import { AccountFace } from '../faces';
import { Row, Section } from '../rows';
import { useAct } from '../useAct';

type ThreePids = { threepids?: { medium: string; address: string }[] };

/** The addresses the homeserver has for the account, for recovery and mail. */
const useEmails = () => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  return useKeptRead({
    view: [account, signIn ?? null, 'email-addresses'],
    read: async () => {
      const answer = (await command('raw.request', {
        method: 'GET',
        path: '/_matrix/client/v3/account/3pid',
      })) as ThreePids | null;
      return (answer?.threepids ?? [])
        .filter(({ medium }) => medium === 'email')
        .map(({ address }) => address);
    },
  });
};

function EmailRow() {
  const { data, error, refetch } = useEmails();
  if (!data && error) {
    return (
      <Row s="email" note="Couldn’t load the email addresses for this account.">
        <Act icon={Icons.Reload} label="Ask the homeserver again" onClick={() => refetch()}>
          Try again
        </Act>
      </Row>
    );
  }
  return (
    <Row s="email" note="Other people won’t see your email addresses on your Dirac profile." below>
      {data?.length === 0 && <PlainValue>None</PlainValue>}
      {data?.map((address) => (
        <PlainValue key={address}>{address}</PlainValue>
      ))}
    </Row>
  );
}

const NOT_HERE = 'Your homeserver does not let you change it.';

function ProfileSection({ who }: { who: AccountSummary }) {
  const command = useCommand();
  const refresh = useRefreshProfile();
  const naming = useAct();
  const [copied, setCopied] = useTimeoutToggle();
  const allowed = useAllowed();
  const mayPicture = allowed?.['m.set_avatar_url']?.enabled !== false;
  const mayName = allowed?.['m.set_displayname']?.enabled !== false;
  // Another app may have changed them. What shows stays if nobody answers.
  useEffect(() => {
    refresh().catch(() => undefined);
  }, [refresh]);
  return (
    <Section title="Profile">
      <EditableProvider value={mayPicture}>
        <PictureRow
          s="picture"
          of={nameOf(who)}
          note={mayPicture ? undefined : NOT_HERE}
          face={<AccountFace who={who} size={64} round={14} />}
          has={!!who.avatarUrl}
          save={(url) => command('profile.setAvatar', { url })}
        />
      </EditableProvider>
      {allowed && maySetBanner(allowed) && <BannerRow who={who} />}
      <EditableProvider value={mayName}>
        <Row s="displayName" note={mayName ? undefined : NOT_HERE} below>
          <TextValue
            label="Display name"
            value={who.displayName ?? ''}
            placeholder={getMxIdLocalPart(who.account)}
            problem={naming.problem}
            busy={naming.busy}
            onSave={(displayName) =>
              naming.run(() => command('profile.setDisplayName', { displayName }))
            }
          />
        </Row>
      </EditableProvider>
      <Row s="matrixId" below>
        <PlainValue>{who.account}</PlainValue>
        <IconButton
          size="300"
          radii="400"
          variant="Surface"
          fill="None"
          aria-label={copied ? 'Copied' : 'Copy the Matrix ID'}
          onClick={async () => {
            if (await copyToClipboard(who.account)) setCopied();
          }}
        >
          <Icon src={copied ? Icons.Check : Icons.File} size="100" />
        </IconButton>
      </Row>
      <EmailRow />
    </Section>
  );
}

/** Asks before it logs the account of this page out on this device. */
export function LogOut({ onClose }: { onClose: () => void }) {
  const { client } = useAppBackend();
  const account = useAccount();
  const signIn = useSignIn();
  const [unsent, setUnsent] = useState<boolean>();
  useEffect(() => {
    let current = true;
    anyUnsent(client, account, signIn).then(
      (answer) => current && setUnsent((was) => was ?? answer)
    );
    return () => {
      current = false;
    };
  }, [client, account, signIn]);
  // It opens as it stays.
  if (unsent === undefined) return null;
  return (
    <DrawerOrModal
      open
      desktopContent
      scope="settings-log-out"
      label="Log out"
      requestClose={onClose}
    >
      <LogoutDialog unsent={unsent} handleClose={onClose} />
    </DrawerOrModal>
  );
}

function LeavingSection() {
  const [leaving, setLeaving] = useState(false);
  const [deleting, setDeleting] = useState(false);
  return (
    <Section title="Leaving">
      <Row s="logOut">
        <Act tone="Critical" icon={Icons.Power} onClick={() => setLeaving(true)}>
          Log out
        </Act>
      </Row>
      <Row s="deleteAccount">
        <Act tone="Critical" icon={Icons.Delete} onClick={() => setDeleting(true)}>
          Delete…
        </Act>
      </Row>
      {leaving && <LogOut onClose={() => setLeaving(false)} />}
      {deleting && <DeleteAccount onClose={() => setDeleting(false)} />}
    </Section>
  );
}

/** Who one is on an account, and the ways to leave it. */
export function AccountPage({ who }: PageProps) {
  return (
    <>
      <ProfileSection who={who} />
      <LeavingSection />
    </>
  );
}
