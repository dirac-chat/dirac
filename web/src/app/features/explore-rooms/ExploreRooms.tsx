import React, { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Icon, IconButton, Icons, Scroll, Text } from 'folds';
import {
  Navigate,
  useLocation,
  useNavigate,
  useNavigationType,
  useParams,
  useSearchParams,
} from 'react-router-dom';
import { useAccount, useStreamItems } from '../../../backend/hooks';
import { Page, PageHeader } from '../../components/page';
import { ScrollTopContainer } from '../../components/scroll-top-container';
import { clientDisplayName, useClientConfig } from '../../hooks/useClientConfig';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { AccountPicture, nameOf } from '../../pages/client/sidebar/AccountRail';
import { loggedInAccounts } from '../../state/backend';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { isServerName } from '../../utils/serverName';
import { EXPLORE_ROOMS } from './ExploreEntry';
import { ExploreTabs, PANEL_ID, tabElementId } from './ExploreTabs';
import { Asked, Place, SUGGESTED, askedIn, ownServer, placeId, placePath } from './place';
import { RoomAt, ServerRooms, SuggestedRooms, SuggestionsRow } from './RoomLists';
import { RoomField } from './RoomField';
import { parseRoomAddress } from './roomAddress';
import { Tab, tabsOf } from './tabs';
import { useExploreServers } from './useExploreServers';
import { useJoins } from './useJoins';
import { useNetworks } from './useListing';
import { forgetServer, useVisitedServers, visitServer } from './visitedServers';
import * as css from './explore.css';

/** Whose page it is, where there could be a doubt. */
function PageAccount({ phone }: { phone: boolean }) {
  const account = useAccount();
  const accounts = loggedInAccounts(useStreamItems('accounts', {}, undefined));
  const own = accounts.find((one) => one.account === account);
  if (!own || accounts.length < 2) return null;
  return (
    <div className={css.Account} data-named={!phone} title={account} data-testid="explore-account">
      <span className={css.AccountFace}>
        <AccountPicture summary={own} />
      </span>
      {!phone && (
        <Text as="span" size="T300" truncate>
          {nameOf(own)}
        </Text>
      )}
    </div>
  );
}

/** How far each page of the history was scrolled, to come back to. */
const scrolled = new Map<string, number>();

function ExplorePage({ place, own, asked }: { place: Place; own: string; asked: Asked }) {
  const account = useAccount();
  const config = useClientConfig();
  const navigate = useNavigate();
  const { key } = useLocation();
  const cameBack = useNavigationType() === 'POP';
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const setMobileNavOpen = useSetMobileNavOpen();
  const scrollRef = useRef<HTMLDivElement>(null);
  const topRef = useRef<HTMLDivElement>(null);
  const joins = useJoins();

  const { servers: added, add, remove } = useExploreServers();
  const visited = useVisitedServers(account);
  const networks = useNetworks() ?? [];
  const featured = config.featuredCommunities;
  const hasSuggestions = !!(featured?.spaces?.length || featured?.rooms?.length);
  const suggested = `Suggested by ${clientDisplayName(config)}`;

  const open = placeId(place);
  // A tab taken away while it is open: its address stays for a moment more.
  const [leaving, setLeaving] = useState<string>();
  if (leaving !== undefined && leaving !== open) setLeaving(undefined);
  const tabs = tabsOf({
    own,
    configured: featured?.servers ?? [],
    added,
    visited,
    networks,
    suggested: hasSuggestions || place.suggested ? suggested : undefined,
    open: leaving === open ? undefined : place,
  });

  const only = tabs.find(({ id }) => id === open);
  const cameTo =
    only?.removable && !place.suggested && !added.includes(place.server) ? place.server : undefined;
  useEffect(() => {
    if (cameTo) visitServer(account, cameTo);
  }, [account, cameTo]);

  // What is typed is the page's own until it is sent; the address says it
  // anew when another search is opened, also by Back.
  const [typed, setTyped] = useState(asked.term);
  const [seen, setSeen] = useState({ key, term: asked.term });
  if (seen.key !== key) {
    setSeen({ key, term: asked.term });
    if (cameBack || seen.term !== asked.term) setTyped(asked.term);
  }

  useLayoutEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollTop = cameBack ? scrolled.get(key) ?? 0 : 0;
  }, [key, cameBack]);

  const go = (to: Place, change: Partial<Asked> = {}) => {
    const path = placePath(to, { ...asked, ...change });
    if (path !== placePath(place, asked)) navigate(path);
  };
  /** Another tab searches for what is typed, sent or not. */
  const openPlace = (to: Place) => go(to, { term: typed.trim() });

  const takeAway = (tab: Tab) => {
    if (tab.place.suggested) return;
    remove(tab.place.server);
    forgetServer(account, tab.place.server);
    if (tab.id !== open) return;
    setLeaving(open);
    openPlace({ server: own });
  };

  const addServer = (server: string): string => {
    const to: Place = { server };
    const id = placeId(to);
    if (!tabs.some((tab) => tab.id === id)) add(server);
    openPlace(to);
    return id;
  };

  const target = parseRoomAddress(asked.term);
  const within = place.suggested ? 'in the suggestions' : `rooms on ${only?.name ?? place.server}`;
  const lists = {
    asked,
    joins,
    onKind: (kind: Asked['kind']) => go(place, { kind }),
  };

  return (
    <Page data-testid="explore-rooms">
      <div className={css.Frame}>
        <PageHeader outlined={false} className={css.Head} data-phone={phone}>
          {phone ? (
            <IconButton onClick={() => setMobileNavOpen(true)} aria-label="Back">
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          ) : (
            <Icon src={Icons.Explore} size="200" />
          )}
          <Text as="h1" size={phone ? 'H4' : 'H3'} truncate className={css.Title}>
            {EXPLORE_ROOMS}
          </Text>
          <PageAccount phone={phone} />
        </PageHeader>
        <ExploreTabs
          tabs={tabs}
          chosen={open}
          onOpen={(tab) => openPlace(tab.place)}
          onTakeAway={takeAway}
          onAdd={addServer}
        />
        <div className={css.Body}>
          <ScrollTopContainer scrollRef={scrollRef} anchorRef={topRef}>
            <IconButton
              onClick={() => scrollRef.current?.scrollTo({ top: 0 })}
              variant="SurfaceVariant"
              radii="Pill"
              outlined
              size="300"
              aria-label="Scroll to Top"
            >
              <Icon src={Icons.ChevronTop} size="300" />
            </IconButton>
          </ScrollTopContainer>
          <Scroll
            ref={scrollRef}
            hideTrack
            visibility="Hover"
            onScroll={(evt) => scrolled.set(key, evt.currentTarget.scrollTop)}
          >
            <div
              id={PANEL_ID}
              role="tabpanel"
              aria-labelledby={tabElementId(open)}
              className={css.Column}
            >
              <div ref={topRef}>
                <RoomField
                  within={within}
                  phone={phone}
                  typed={typed}
                  searched={asked.term}
                  onType={setTyped}
                  onSearch={(term) => go(place, { term })}
                />
              </div>
              {target && <RoomAt target={target} joins={joins} />}
              {!target && place.suggested && <SuggestedRooms {...lists} />}
              {!target && !place.suggested && (
                <ServerRooms
                  {...lists}
                  place={place}
                  scrollRef={scrollRef}
                  own={open === own}
                  suggestions={
                    hasSuggestions && (
                      <SuggestionsRow name={suggested} onOpen={() => openPlace(SUGGESTED)} />
                    )
                  }
                />
              )}
            </div>
          </Scroll>
        </div>
      </div>
    </Page>
  );
}

/** The part of the address where a server stands, for the suggestions. */
const SUGGESTED_PART = 'featured';

/**
 * Explore Rooms: the rooms and spaces servers list for everyone, a tab for
 * each server. The bare address leads on to the account's own server.
 */
export function ExploreRooms() {
  const own = ownServer(useAccount());
  const { server: part } = useParams();
  const [search] = useSearchParams();
  const asked = askedIn(search);
  if (part === SUGGESTED_PART) return <ExplorePage place={SUGGESTED} own={own} asked={asked} />;

  const server = part?.toLowerCase();
  if (!isServerName(server)) {
    return <Navigate to={placePath({ server: own }, asked)} replace />;
  }
  const instance = (server === own && search.get('instance')) || undefined;
  return <ExplorePage place={{ server, instance }} own={own} asked={asked} />;
}
