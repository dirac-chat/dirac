import React, { useEffect } from 'react';
import { copyAccessToken, showDeveloperTools } from '../../../../backend/accessTokenClipboard';
import { useAccount, useCommand, useStreamItems } from '../../../../backend/hooks';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { appAnswers, backendRuns } from '../../../host/ways';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import type { PageProps } from '../SettingsPlace';
import { AsWithLists } from '../As';
import { Act } from '../controls';
import { Diagnostics } from '../developer/Diagnostics';
import { EventList } from '../developer/EventList';
import { WhoseAccount } from '../frame';
import { Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../../../state/preferences';
import { Problem, useAct } from '../useAct';
import { useSettingsPlace, useSettingsAddress } from '../useSettingsPlace';

const tellTools = (account: string | null) =>
  // An app that was not told refuses to copy, and says so then.
  showDeveloperTools(account).catch(() => undefined);

function AccessToken({ who }: { who: AccountSummary }) {
  const [copied, setCopied] = useTimeoutToggle();
  const copying = useAct();
  // The apps copy only the token of the account whose tools are open.
  useEffect(() => {
    tellTools(who.account);
    return () => {
      tellTools(null);
    };
  }, [who.account]);
  // A Dirac server keeps it to itself.
  if (backendRuns() === 'server' && !appAnswers()) return null;
  const copy = async () => {
    await copyAccessToken(who.account, who.slot);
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
          <AccessToken who={who} />
        </Section>
        <AccountData />
      </AsWithLists>
    </>
  );
}
