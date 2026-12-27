import React, { RefObject, useEffect, useLayoutEffect, useRef, useState } from 'react';
import classNames from 'classnames';
import { Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { useSearchParams } from 'react-router-dom';
import { useAccount } from '../../../backend/hooks';
import { Act } from '../../components/act';
import { Page, PageHeader } from '../../components/page';
import { WhosePage } from '../../components/whose-page';
import { useRoomNavigate } from '../../hooks/useRoomNavigate';
import { useRoomList } from '../../hooks/useRooms';
import { ScreenSize, useScreenSizeContext } from '../../hooks/useScreenSize';
import { useSetMobileNavOpen } from '../../state/mobileNav';
import { getMxIdServer } from '../../utils/matrix';
import { Person, PeopleFinder, usePeopleFinder } from '../people-finder';
import { addressIn, knownPeople, personOf } from '../people-finder/people';
import { PersonFace } from '../preferences/faces';
import * as frame from '../preferences/frame.css';
import * as rows from '../preferences/rows.css';
import { Toggle } from '../preferences/rows';
import { Problem } from '../preferences/useAct';
import * as page from '../space-rooms/page.css';
import { chatWith, newChatProblem } from './chatRequest';
import { pickedHere } from './pickedHere';
import { useCopyUserLink } from './useCopyUserLink';
import { MeantPresses } from '../../hooks/useMeantPress';
import { useStartChat } from './useStartChat';
import * as css from './newChat.css';
import { RunsOn } from '../../styles/RunsOn.css';

/** The person picked, and what the chat will be. */
function Chosen({
  person,
  title,
  onOther,
}: {
  person: Person;
  /** The page's title, which has the focus first where an address named the person. */
  title: RefObject<HTMLHeadingElement | null> | undefined;
  onOther: () => void;
}) {
  const own = useAccount();
  const start = useStartChat();
  const card = useRef<HTMLFormElement>(null);
  const running = useRef(false);
  const [encrypted, setEncrypted] = useState(true);
  const [busy, setBusy] = useState(false);
  const [looking, setLooking] = useState(false);
  const [problem, setProblem] = useState<string>();

  // Its buttons are the next stops of the Tab key.
  const first = useRef(title ?? card);
  useEffect(() => first.current.current?.focus({ preventScroll: true }), []);

  const begin = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    setProblem(undefined);
    try {
      await start(person.userId, encrypted, setLooking);
    } catch (error) {
      setProblem(newChatProblem(error, getMxIdServer(own) ?? own));
    }
    running.current = false;
    setBusy(false);
  };

  return (
    // Enter starts the chat as soon as the card has the focus.
    // eslint-disable-next-line jsx-a11y/no-noninteractive-element-interactions
    <form
      ref={card}
      className={css.Card}
      tabIndex={-1}
      aria-label={`New chat with ${person.name}`}
      onSubmit={(evt) => {
        evt.preventDefault();
        begin();
      }}
      onKeyDown={(evt) => {
        if (evt.key === 'Enter' && evt.target === evt.currentTarget && !evt.repeat) begin();
      }}
    >
      <div className={css.Who}>
        <PersonFace
          id={person.userId}
          name={person.name}
          picture={person.picture}
          size={48}
          round={12}
        />
        <span className={css.WhoWords}>
          <Text as="span" className={css.WhoName} truncate>
            {person.name}
          </Text>
          <Text as="span" size="T200" priority="300" className={rows.Tight}>
            {person.userId}
          </Text>
        </span>
      </div>
      <Toggle
        title="Encrypt the messages"
        note="Cannot be turned off later."
        value={encrypted}
        disabled={busy}
        onChange={setEncrypted}
      />
      <Problem>{problem}</Problem>
      <div className={classNames(css.Acts, page.Reach)}>
        <Act disabled={busy} onClick={onOther}>
          Someone else
        </Act>
        <MeantPresses opens>
          <Act tone="Primary" icon={Icons.Message} busy={busy} submit>
            {looking ? 'Looking for a chat' : 'Start chat'}
          </Act>
        </MeantPresses>
      </div>
    </form>
  );
}

function OwnAddress() {
  const own = useAccount();
  const [copied, copy] = useCopyUserLink();
  return (
    <div className={classNames(css.Own, page.Reach)}>
      <div className={css.OwnWords}>
        <Text size="T300">Your address</Text>
        <Text size="T200" priority="300" className={rows.Tight}>
          {own}
        </Text>
      </div>
      <Act icon={copied ? Icons.Check : Icons.Link} onClick={copy}>
        {copied ? 'Copied' : 'Copy link'}
      </Act>
    </div>
  );
}

function NewChatPage({ asked }: { asked: string | undefined }) {
  const own = useAccount();
  const phone = useScreenSizeContext() === ScreenSize.Mobile;
  const openNav = useSetMobileNavOpen();
  const rooms = useRoomList();
  const { navigateRoom } = useRoomNavigate();
  const finder = usePeopleFinder();
  const [person, setPerson] = useState<Person | undefined>(
    () =>
      (asked && knownPeople(rooms, own).find((one) => one.userId === asked)) ||
      (asked && asked !== own ? personOf({ userId: asked }) : undefined)
  );
  // The card has the focus once the user picked the person, never because of
  // an address alone: Enter starts the chat there.
  const title = useRef<HTMLHeadingElement>(null);
  const [byAddress, setByAddress] = useState(() => asked !== undefined && !pickedHere(asked));

  // Asked for by address: a chat there is takes this page's place.
  const there = asked && person?.userId === asked ? chatWith(rooms, asked) : undefined;
  const led = useRef(false);
  useLayoutEffect(() => {
    if (!there || led.current) return;
    led.current = true;
    navigateRoom(there, undefined, { replace: true });
  }, [there, navigateRoom]);

  const pick = (one: Person) => {
    const chat = chatWith(rooms, one.userId);
    if (chat) navigateRoom(chat);
    else setPerson(one);
  };

  // Nothing of this page shows on the way to a chat there is.
  if (there) return <Page className={rows.Fill} />;
  return (
    <Page className={rows.Fill} data-testid="new-chat">
      <PageHeader className={phone ? page.TopPhone : rows.Top}>
        <div className={frame.Header}>
          {phone ? (
            <IconButton
              variant="Surface"
              fill="None"
              onClick={() => openNav(true)}
              aria-label="Back"
            >
              <Icon src={Icons.ArrowLeft} />
            </IconButton>
          ) : (
            <Icon className={page.PageIcon} src={Icons.Mention} size="200" />
          )}
          <div className={page.PageName}>
            <Text
              ref={title}
              as="h1"
              size={phone ? 'H4' : 'H3'}
              truncate
              tabIndex={-1}
              style={{ outline: 'none' }}
            >
              New chat
            </Text>
          </div>
          <WhosePage phone={phone} />
        </div>
      </PageHeader>
      <div className={css.Under}>
        <Scroll className={RunsOn} hideTrack visibility="Hover">
          <div className={css.Body}>
            {person && (
              <Chosen
                person={person}
                title={byAddress ? title : undefined}
                onOther={() => {
                  setByAddress(false);
                  setPerson(undefined);
                }}
              />
            )}
            {!person && (
              <PeopleFinder
                finder={finder}
                label="Find someone"
                standing={({ userId }) => (chatWith(rooms, userId) ? { words: 'Open chat' } : {})}
                onPick={pick}
              />
            )}
            <OwnAddress />
          </div>
        </Scroll>
      </div>
    </Page>
  );
}

/** New chat: someone found by name or address, and the chat with them. */
export function NewChat() {
  const account = useAccount();
  const [search] = useSearchParams();
  const asked = addressIn(search.get('userId') ?? '');
  // Another person asked for, or another account, starts anew.
  return <NewChatPage key={`${account} ${asked ?? ''}`} asked={asked} />;
}
