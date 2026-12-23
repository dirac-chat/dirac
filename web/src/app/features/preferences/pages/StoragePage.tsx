import React, { ReactNode, useEffect, useState } from 'react';
import { Text } from 'folds';
import type { AccountSummary } from '../../../../backend/protocol.gen';
import { useBackend, useCommand, useStreamValue } from '../../../../backend/hooks';
import {
  StoreEncryption,
  storeEncryption,
  storeEncryptionText,
} from '../../../../backend/storeEncryption';
import { backendRuns } from '../../../host/ways';
import { useMediaClient } from '../../../hooks/useMediaClient';
import { nameOf } from '../../../pages/client/sidebar/AccountRail';
import { clearCacheAndReload } from '../../../utils/clearCache';
import type { PageProps } from '../SettingsPlace';
import { As } from '../As';
import { settingInfo } from '../catalogue';
import { Act, Choice, Opens, PlainValue } from '../controls';
import { AccountFace } from '../faces';
import { ResetIndex, canRemake, indexProblem } from '../indexed';
import { useFollow } from '../links';
import { usePlatform } from '../platform';
import { LinkRow, Row, Section, Spot, Toggle } from '../rows';
import { shownSize } from '../sizes';
import { Problem, useAct } from '../useAct';
import { Prefetch, usePrefetch } from '../usePrefetch';
import { Used, useStorageUse } from '../useStorageUse';
import { PrefetchSection } from './PrefetchSettings';
import * as css from './storage.css';

/** How the app keeps the data here, where an app keeps it. */
const useEncryptionText = (): string | undefined => {
  const [encryption, setEncryption] = useState<StoreEncryption>();
  useEffect(() => {
    storeEncryption().then(setEncryption, () => undefined);
  }, []);
  return storeEncryptionText(encryption);
};

function UsedRow({ used: { total, parts } }: { used: Used }) {
  const encryption = useEncryptionText();
  if (total === undefined) return encryption ? <Row s="used" note={encryption} /> : null;
  return (
    <Row
      s="used"
      note={encryption}
      under={
        parts.length > 0 && (
          <>
            <div className={css.Bar} role="img" aria-label={`${shownSize(total)} in all`}>
              {parts.map((part) => (
                <span
                  key={part.name}
                  style={{ flexGrow: part.bytes, backgroundColor: part.tint }}
                />
              ))}
            </div>
            <div className={css.Legend}>
              {parts.map((part) => (
                <span key={part.name} className={css.Part} data-part>
                  <span className={css.Swatch} style={{ backgroundColor: part.tint }} />
                  <Text as="span" size="T200" className={css.PartName}>
                    {part.name}
                  </Text>
                  <Text as="span" size="T200" priority="300">
                    {shownSize(part.bytes)}
                  </Text>
                </span>
              ))}
            </div>
          </>
        )
      }
    >
      <PlainValue>{shownSize(total)}</PlainValue>
    </Row>
  );
}

function DeletePictures({ prefetch }: { prefetch: Prefetch }) {
  const { state, clear } = prefetch;
  const clearing = useAct();
  if (!state) return null;
  const kept = [state.pictures, state.thumbnails, state.generated, state.videos];
  const none = kept.every((pool) => pool.bytes === 0);
  return (
    <Row
      title="Delete the pictures kept here"
      note="They load again when you look at them."
      under={clearing.problem && <Problem>{clearing.problem}</Problem>}
    >
      <Act
        busy={clearing.busy}
        disabled={none}
        label="Delete the pictures kept here"
        onClick={() => clearing.run(clear)}
      >
        Delete
      </Act>
    </Row>
  );
}

/** With what it takes here, where that is known. */
const withSize = (text: string, bytes: number | undefined): string =>
  bytes ? `${text} · ${shownSize(bytes)}` : text;

/** Clears one account's cache; with several, the one chosen. */
function ClearCache({ who, accounts, used }: PageProps & { used: Used }) {
  const backend = useBackend();
  const media = useMediaClient();
  const clearing = useAct();
  const clear = ({ account, signIn }: AccountSummary) =>
    clearing.run(() =>
      clearCacheAndReload(backend, account, account === who.account ? media : undefined, signIn)
    );
  let control: ReactNode = (
    <Act busy={clearing.busy} label="Clear cache and reload" onClick={() => clear(who)}>
      Clear
    </Act>
  );
  if (accounts.length > 1) {
    control = (
      <Opens label="Clear the cache of" shown="Clear" minWidth={240} disabled={clearing.busy}>
        {(close) =>
          accounts.map((one) => {
            const use = used.of(one.account);
            const note = withSize(one.account, use && use.rooms + use.media);
            return (
              <Choice
                key={one.account}
                option={{ value: one.account, label: nameOf(one), note }}
                chosen={false}
                onChoose={() => {
                  close();
                  clear(one);
                }}
              />
            );
          })
        }
      </Opens>
    );
  }
  return (
    <Row s="clearCache" under={clearing.problem && <Problem>{clearing.problem}</Problem>}>
      {control}
    </Row>
  );
}

/** Whether one account's encrypted rooms are indexed for search on this device. */
function IndexSwitch({ who, alone, used }: { who: AccountSummary; alone: boolean; used: Used }) {
  const index = useStreamValue('searchIndex', {}, who.account);
  const command = useCommand();
  const setting = useAct();
  const unavailable = indexProblem(index?.unavailable);
  const rooms = index?.rooms.length ?? 0;
  const indexed = rooms === 1 ? '1 room indexed' : `${rooms} rooms indexed`;
  let note: string | undefined;
  if (index) note = withSize(index.enabled ? indexed : 'No index', used.of(who.account)?.index);
  const [resetting, setResetting] = useState(false);
  const row = {
    before: alone ? undefined : <AccountFace who={who} size={32} />,
    title: alone ? 'Search index' : nameOf(who),
    note: alone ? settingInfo('index').note : note,
  };
  // Before it is known, a switch would say that there is none.
  const toggle = !index ? (
    <Row {...row} />
  ) : (
    <Toggle
      {...row}
      value={index.enabled}
      disabled={setting.busy}
      onChange={(enabled) =>
        setting.run(async () => {
          await command('search.setIndexing', { enabled, onlyIfUnset: false });
          await used.refresh();
        })
      }
      under={
        (setting.problem ?? unavailable) && <Problem>{setting.problem ?? unavailable}</Problem>
      }
    />
  );
  return (
    <>
      {toggle}
      {canRemake(index?.unavailable) && (
        <Row title="Delete this index and make it again">
          <Act tone="Critical" onClick={() => setResetting(true)}>
            Delete…
          </Act>
        </Row>
      )}
      {resetting && <ResetIndex keepPicks unread onClose={() => setResetting(false)} />}
    </>
  );
}

function IndexSection({ who, accounts, used }: PageProps & { used: Used }) {
  const follow = useFollow();
  const alone = accounts.length === 1;
  return (
    <Section title="Searching encrypted rooms">
      <Spot s="index">
        {!alone && (
          <Text size="T200" priority="300" className={css.Lead}>
            {settingInfo('index').note}
          </Text>
        )}
        {accounts.map((one) => (
          <As key={one.account} who={one}>
            <IndexSwitch who={one} alone={alone} used={used} />
          </As>
        ))}
      </Spot>
      <LinkRow
        title="Indexed rooms"
        onClick={() => follow({ page: 'indexedRooms', account: who.account }, 'index')}
      />
    </Section>
  );
}

/** What Dirac keeps on this device, or on the server it runs on. */
export function StoragePage({ who, accounts }: PageProps) {
  const prefetch = usePrefetch({ watch: true });
  const used = useStorageUse(prefetch, backendRuns() === 'page');
  const onServer = usePlatform() === 'server';
  return (
    <>
      <Section
        title={onServer ? 'On this Dirac server' : 'On this device'}
        note={accounts.length > 1 ? 'All accounts together.' : undefined}
      >
        <UsedRow used={used} />
        {prefetch.offered && <DeletePictures prefetch={prefetch} />}
        <ClearCache who={who} accounts={accounts} used={used} />
      </Section>
      {prefetch.offered && <PrefetchSection prefetch={prefetch} />}
      <IndexSection who={who} accounts={accounts} used={used} />
    </>
  );
}
