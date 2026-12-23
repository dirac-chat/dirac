import React from 'react';
import { useAccount, useCommand, useStreamItems } from '../../../../backend/hooks';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { copyText } from '../../../utils/dom';
import type { PageProps } from '../SettingsPlace';
import { AsWithLists } from '../As';
import { Act } from '../controls';
import { Diagnostics } from '../developer/Diagnostics';
import { EventList } from '../developer/EventList';
import { WhoseAccount } from '../frame';
import { Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../store';
import { Problem, useAct } from '../useAct';
import { useSettingsPlace, useSettingsAddress } from '../useSettingsPlace';

function AccessToken() {
  const media = useMediaClient();
  const [copied, setCopied] = useTimeoutToggle();
  const copying = useAct();
  const token = media.getAccessToken();
  // A Dirac server keeps it to itself.
  if (!token) return null;
  const copy = async () => {
    if (!(await copyText(token))) throw new Error('It could not be copied.');
    setCopied();
  };
  return (
    <Row
      s="token"
      note="Whoever has it can act as you until you log out here."
      under={copying.problem && <Problem>{copying.problem}</Problem>}
    >
      <Act label="Copy the access token" busy={copying.busy} onClick={() => copying.run(copy)}>
        {copied ? 'Copied' : 'Copy'}
      </Act>
    </Row>
  );
}

/** What encryption keeps in the account's data. */
const KEEPS_KEYS = /^m\.(secret_storage|cross_signing|megolm_backup)\./;
const riskOfData = (type: string): string | undefined =>
  KEEPS_KEYS.test(type)
    ? 'A wrong value here can lock you out of your encrypted messages.'
    : undefined;

function AccountData() {
  const command = useCommand();
  const entries = useStreamItems('accountDataEvents', {}, useAccount());
  return (
    <Section title="Account data">
      <Spot s="accountData">
        <EventList
          entries={entries}
          what="account data"
          title="Account Data"
          names={['type']}
          riskOf={riskOfData}
          onSave={({ type, content }) => command('account.setData', { type, content })}
        />
      </Spot>
    </Section>
  );
}

/** For whoever looks into how Dirac and Matrix work. Shown while the tools are on. */
export function DeveloperPage({ who, accounts }: PageProps) {
  const [hidden, setHidden] = useSetting('showHiddenEvents');
  const { replace } = useSettingsPlace();
  const address = useSettingsAddress();
  return (
    <>
      <Section title="Chats">
        <Toggle s="hiddenEvents" value={hidden} onChange={setHidden} />
      </Section>
      <Section title="This window">
        <Diagnostics />
      </Section>
      <AsWithLists key={who.account} who={who}>
        <Section
          title="One account"
          mark={
            accounts.length > 1 && (
              <WhoseAccount
                accounts={accounts}
                value={who}
                onChange={(account) => replace({ ...address, at: undefined, account })}
              />
            )
          }
        >
          <AccessToken />
        </Section>
        <AccountData />
      </AsWithLists>
    </>
  );
}
