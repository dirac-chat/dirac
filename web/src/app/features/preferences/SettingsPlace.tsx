import React, { ReactNode, useEffect, useMemo, useRef, useState } from 'react';
import { Box, Icon, IconButton, Icons, Scroll, Text, toRem } from 'folds';
import type { AccountSummary } from '../../../backend/protocol.gen';
import { PageNav, PageNavHeader, SettingsPageRoot } from '../../components/page';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { As, AsWithLists } from './As';
import type { SettingsAddress } from './address';
import {
  Found,
  Layer,
  PAGES,
  PageId,
  SettingId,
  findSettings,
  isPage,
  pageInfo,
  settingInfo,
} from './catalogue';
import {
  AccountRow,
  MenuEntry,
  MenuHeading,
  SettingsPage,
  WhoseAccount,
  WhoseAll,
  WhoseIcon,
} from './frame';
import { LinksProvider } from './links';
import { Platform, usePlatform } from './platform';
import { FoundProvider, Mark, onlyHere, pathOf } from './rows';
import { SearchField, onResultKeys } from './SearchField';
import { useSetting } from './store';
import { useSettingsAccount, useSettingsAccounts } from './useSettingsAccounts';
import { useSettingsPlace } from './useSettingsPlace';
import { nameOf } from '../../pages/client/sidebar/AccountRail';
import * as css from './frame.css';
import { AccountPage, LogOut } from './pages/AccountPage';
import { NotificationsPage } from './pages/NotificationsPage';
import { PrivacyPage } from './pages/PrivacyPage';
import { DevicesPage } from './pages/DevicesPage';
import { EmojisPage } from './pages/EmojisPage';
import { OwnPackPage } from './pages/OwnPackPage';
import { AppearancePage } from './pages/AppearancePage';
import { MessagesPage } from './pages/MessagesPage';
import { MediaPage } from './pages/MediaPage';
import { AppPage } from './pages/AppPage';
import { StoragePage } from './pages/StoragePage';
import { IndexedRoomsPage } from './pages/IndexedRoomsPage';
import { DeveloperPage } from './pages/DeveloperPage';
import { AboutPage } from './pages/AboutPage';

const APP_NAMES: Record<Platform, string> = {
  desktop: 'Desktop App',
  android: 'Android App',
  web: 'This Browser',
  server: 'This Browser',
};

export const pageName = (id: PageId, platform: Platform): string =>
  id === 'app' ? APP_NAMES[platform] : pageInfo(id).name;

/** The page a link was followed from, by name; a room's is told by the room. */
const nameOfFrom = ({ page, room }: SettingsAddress, platform: Platform): string => {
  if (room || !page || !isPage(page)) return 'the room';
  return pageName(page, platform);
};

export type PageProps = {
  /** The account whose settings show. */
  who: AccountSummary;
  /** Every account on this device; with one, whose a setting is goes unsaid. */
  accounts: AccountSummary[];
};

const VIEWS: Record<PageId, (props: PageProps) => ReactNode> = {
  account: AccountPage,
  notifications: NotificationsPage,
  privacy: PrivacyPage,
  devices: DevicesPage,
  emojis: EmojisPage,
  ownPack: OwnPackPage,
  appearance: AppearancePage,
  messages: MessagesPage,
  media: MediaPage,
  app: AppPage,
  storage: StoragePage,
  indexedRooms: IndexedRoomsPage,
  developer: DeveloperPage,
  about: AboutPage,
};

/** `text` with the first of the words looked for marked in it. */
function Marked({ text, query }: { text: string; query: string }) {
  const at = query
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean)
    .map((word) => ({ start: text.toLowerCase().indexOf(word), length: word.length }))
    .find((one) => one.start >= 0);
  if (!at) return text;
  return (
    <>
      {text.slice(0, at.start)}
      <mark className={css.ResultMark}>{text.slice(at.start, at.start + at.length)}</mark>
      {text.slice(at.start + at.length)}
    </>
  );
}

function Results({
  query,
  found,
  several,
  onOpen,
}: {
  query: string;
  found: Found[];
  several: boolean;
  onOpen: (id: SettingId) => void;
}) {
  const platform = usePlatform();
  return (
    <>
      <Text size="T300" priority="300" role="status" style={{ padding: found.length ? 0 : 12 }}>
        {found.length === 0 &&
          'No setting is called that. Room and space settings are in the menu of each room and space.'}
      </Text>
      {found.map(({ id, info }, index) => (
        <button
          key={id}
          type="button"
          className={css.Result}
          data-first={index === 0}
          data-result={id}
          onClick={() => onOpen(id)}
          onKeyDown={onResultKeys}
        >
          <Text as="span" size="T300" className={css.ResultName}>
            <Marked text={info.title} query={query} />
          </Text>
          <Text as="span" size="T200" priority="300" style={{ display: 'block' }}>
            {pathOf(id, pageName(info.page, platform))}
          </Text>
          {several && onlyHere(id) && <Mark kind="device" />}
        </button>
      ))}
    </>
  );
}

/** One's own settings: the menu in the room list's place, the page in the chat's. */
export function SettingsPlace({ address }: { address: SettingsAddress }) {
  const place = useSettingsPlace();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const platform = usePlatform();
  const [developer] = useSetting('developerTools');
  const accounts = useSettingsAccounts();
  const who = useSettingsAccount(accounts, address.account);
  const several = accounts.length > 1;

  const asked = address.page && isPage(address.page) ? address.page : undefined;
  const page = asked ?? (phone ? undefined : 'account');
  // A phone's menu slides over the page last open, which stays under it.
  const [last, setLast] = useState<PageId | undefined>(page);
  useEffect(() => {
    if (page) setLast(page);
  }, [page]);
  const shown = page ?? last;

  const [query, setQuery] = useState('');
  const results = useRef<HTMLElement>(null);
  const found = useMemo(
    () => findSettings(query, platform, developer),
    [query, platform, developer]
  );

  const [leaving, setLeaving] = useState<AccountSummary>();

  const { account } = address;
  const choose = phone ? place.openFromMenu : place.replace;
  const openPage = (next: PageId, at?: SettingId) => choose({ page: next, account, at });
  const openFound = (id: SettingId) => {
    openPage(settingInfo(id).page, id);
    if (phone) setQuery('');
  };
  const changeAccount = (next: string) =>
    place.replace({ ...address, at: undefined, from: undefined, account: next });

  const entries = (layer: Layer | 'none') =>
    PAGES.filter(
      (one) => one.layer === layer && !one.under && (one.id !== 'developer' || developer)
    ).map((one) => (
      <MenuEntry
        key={one.id}
        icon={one.icon}
        name={pageName(one.id, platform)}
        selected={!phone && !!page && (pageInfo(page).under ?? page) === one.id}
        onClick={() => openPage(one.id)}
      />
    ));

  const menu = (
    <PageNav size="400">
      <PageNavHeader outlined={false}>
        <Box grow="Yes">
          <Text as="span" size="H4" truncate>
            Settings
          </Text>
        </Box>
        {phone && (
          <IconButton variant="Background" onClick={place.close} aria-label="Close settings">
            <Icon src={Icons.Cross} />
          </IconButton>
        )}
      </PageNavHeader>
      <Box grow="Yes" direction="Column" style={{ minHeight: 0 }} data-settings-menu>
        <SearchField
          query={query}
          onQuery={setQuery}
          results={results}
          onOpenFirst={() => found[0] && openFound(found[0].id)}
        />
        <Box grow="Yes" direction="Column" style={{ minHeight: 0 }}>
          <Scroll variant="Background" size="300" hideTrack visibility="Hover">
            <nav ref={results} className={css.Menu} aria-label="Settings">
              {query.trim() ? (
                <Results query={query} found={found} several={several} onOpen={openFound} />
              ) : (
                <>
                  {several && who ? (
                    <div className={css.Group}>
                      <AccountRow accounts={accounts} value={who} onChange={changeAccount} />
                      {entries('account')}
                    </div>
                  ) : (
                    <div className={css.Entries}>
                      <MenuHeading first>Account</MenuHeading>
                      {entries('account')}
                    </div>
                  )}
                  <div className={css.Entries}>
                    <MenuHeading>{several ? 'All accounts' : 'App'}</MenuHeading>
                    {entries('you')}
                    <MenuHeading>This device</MenuHeading>
                    {entries('device')}
                    <div style={{ height: toRem(14) }} />
                    {entries('none')}
                    {who && (
                      <MenuEntry
                        icon={Icons.Power}
                        name={several ? `Log out of ${nameOf(who)}` : 'Log out'}
                        tone="Critical"
                        onClick={() => setLeaving(who)}
                      />
                    )}
                  </div>
                </>
              )}
            </nav>
          </Scroll>
        </Box>
      </Box>
      {leaving && (
        <As who={leaving}>
          <LogOut onClose={() => setLeaving(undefined)} />
        </As>
      )}
    </PageNav>
  );

  const info = shown && pageInfo(shown);
  let whose: ReactNode;
  if (several && who && info?.layer === 'account') {
    whose = <WhoseAccount accounts={accounts} value={who} onChange={changeAccount} />;
  } else if (several && info?.layer === 'you') whose = <WhoseAll accounts={accounts} />;
  else if (info?.id === 'storage' && platform === 'server') {
    whose = <WhoseIcon icon={Icons.Server}>Dirac server</WhoseIcon>;
  } else if (several && info?.layer === 'device') {
    whose = <WhoseIcon icon={Icons.Monitor}>This device</WhoseIcon>;
  }
  const View = shown && VIEWS[shown];
  const { from } = address;
  const here: SettingsAddress = { page: shown, account };
  // Where no link led, a page that a row of another opens goes up to that one.
  const up = info?.under;
  let back: { name: string; go: () => void } | undefined;
  if (from) back = { name: nameOfFrom(from, platform), go: place.goBack };
  else if (up) {
    back = { name: pageName(up, platform), go: () => place.replace({ page: up, account }) };
  }

  return (
    <SettingsPageRoot
      pageOpen={page !== undefined}
      hasPage={shown !== undefined}
      onPageOpenChange={(open) => {
        if (!open) place.toMenu();
        else if (last) openPage(last);
      }}
      nav={menu}
    >
      {info && who && (
        <FoundProvider value={address.at}>
          <LinksProvider here={here}>
            <SettingsPage
              // Another account's page is another page: nothing typed or read
              // for one shows for the other.
              key={info.layer === 'account' ? `${info.id} ${who.account}` : info.id}
              name={pageName(info.id, platform)}
              whose={whose}
              back={back}
              onMenu={place.toMenu}
              onClose={place.close}
            >
              {View && info.layer === 'account' && (
                <AsWithLists who={who}>
                  <View who={who} accounts={accounts} />
                </AsWithLists>
              )}
              {View && info.layer !== 'account' && <View who={who} accounts={accounts} />}
            </SettingsPage>
          </LinksProvider>
        </FoundProvider>
      )}
    </SettingsPageRoot>
  );
}
