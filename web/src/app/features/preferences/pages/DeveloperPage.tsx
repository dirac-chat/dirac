import React, { useMemo, useState } from 'react';
import { Icon, Icons, Input } from 'folds';
import type { AccountSummary, JsonValue } from '../../../../backend/protocol.gen';
import { useAccount, useCommand, useStreamItems } from '../../../../backend/hooks';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { useTimeoutToggle } from '../../../hooks/useTimeoutToggle';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import { copyToClipboard } from '../../../utils/dom';
import type { PageProps } from '../SettingsPlace';
import { AsWithLists } from '../As';
import { Act } from '../controls';
import { Diagnostics } from '../developer/Diagnostics';
import { JsonDialog } from '../developer/JsonDialog';
import { WhoseAccount } from '../frame';
import { LinkRow, Row, Section, Spot, Toggle } from '../rows';
import { useSetting } from '../store';
import { useSettingsPlace, useSettingsAddress } from '../useSettingsPlace';
import * as css from '../controls.css';

function AccessToken() {
  const media = useMediaClient();
  const [copied, setCopied] = useTimeoutToggle();
  return (
    <Row
      s="token"
      note="Whoever has it can read and write everything as you, until you log out here."
    >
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

function AccountData({ who }: { who: AccountSummary }) {
  const command = useCommand();
  const account = useAccount();
  const entries = useStreamItems('accountDataEvents', {}, account);
  const [query, setQuery] = useState('');
  const [open, setOpen] = useState<string>();
  const [adding, setAdding] = useState(false);
  const shown = useMemo(() => {
    const wanted = query.trim().toLowerCase();
    return entries
      .filter(({ type }) => type.toLowerCase().includes(wanted))
      .sort((a, b) => a.type.localeCompare(b.type));
  }, [entries, query]);
  const now = entries.find(({ type }) => type === open);
  const save = ({ type, content }: { type: string; content: JsonValue }) =>
    command('account.setData', { type, content });
  return (
    <Section title="Account data" note={`What ${nameOf(who)} keeps on its homeserver.`}>
      <Spot s="accountData">
        <Row title={`${entries.length.toLocaleString()} kinds`}>
          <Act icon={Icons.Plus} label="Add account data" onClick={() => setAdding(true)}>
            Add
          </Act>
        </Row>
        <div className={css.WideField}>
          <Input
            variant="Secondary"
            size="400"
            radii="400"
            aria-label="Find account data by its type"
            placeholder="Find by type"
            value={query}
            before={<Icon size="100" src={Icons.Search} />}
            onChange={(evt: React.ChangeEvent<HTMLInputElement>) => setQuery(evt.target.value)}
          />
        </div>
        {shown.map(({ type }) => (
          <LinkRow key={type} title={type} onClick={() => setOpen(type)} />
        ))}
        {entries.length > 0 && shown.length === 0 && <Row title="No type has that in it" />}
      </Spot>
      {now && (
        <JsonDialog
          title="Account Data"
          named={{ type: now.type }}
          content={now.content}
          onSave={save}
          onClose={() => setOpen(undefined)}
        />
      )}
      {adding && (
        <JsonDialog
          title="New Account Data"
          named={{ type: '' }}
          names={['type']}
          content={{}}
          onSave={save}
          onClose={() => setAdding(false)}
        />
      )}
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
        <AccountData who={who} />
      </AsWithLists>
    </>
  );
}
