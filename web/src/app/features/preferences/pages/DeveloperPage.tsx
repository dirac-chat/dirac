import React from 'react';
import { useAccount, useCommand, useStreamItems } from '../../../../backend/hooks';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { copyToClipboard } from '../../../utils/dom';
import type { PageProps } from '../SettingsPlace';
import { AsWithLists } from '../As';
import { Act } from '../controls';
import { Diagnostics } from '../developer/Diagnostics';
import { EventList } from '../developer/EventList';
import { WhoseAccount } from '../frame';
import { Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../store';
import { useSettingsPlace, useSettingsAddress } from '../useSettingsPlace';

function AccessToken() {
  const media = useMediaClient();
  const [copied, setCopied] = useTimeoutToggle();
  return (
    <Row s="token" note="Whoever has it can act as you until you log out here.">
      <Act
        label="Copy the access token"
        disabled={!media.getAccessToken()}
        onClick={() => {
          copyToClipboard(media.getAccessToken() ?? '');
          setCopied();
        }}
      >
        {copied ? 'Copied' : 'Copy'}
      </Act>
    </Row>
  );
}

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
