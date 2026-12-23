import { useEffect, useLayoutEffect, useRef } from 'react';
import { useAtom } from 'jotai';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { useRoomNavigate } from '../../../hooks/useRoomNavigate';
import { ScreenSize, useScreenSizeContext } from '../../../hooks/useScreenSize';
import { callChatAtom } from '../../../state/callEmbed';
import { mobileOrTablet } from '../../../utils/user-agent';
import {
  addressParams,
  coverRoom,
  focusComposer,
  sideSearchCarried,
  sideSearchFits,
} from '../side-search/sideSearch';
import { Beside, besideOf, withBeside } from './besideAddress';

/** Kept in the history entry a page was opened with: closing it steps back over it. */
type PageState = { besideOpened?: boolean } | null;

// Set by the button that opens the list: the list takes the keyboard then,
// and only then.
let opened = false;
/** Whether the list was opened by its button just now; asked once. */
export const takeOpened = (): boolean => {
  const was = opened;
  opened = false;
  return was;
};

/** The focus after the list closed: where one writes, or the button that opened it. */
const giveFocusBack = () => {
  // The message box would bring up the on-screen keyboard.
  if (mobileOrTablet()) document.querySelector<HTMLElement>('[data-room-menu]')?.focus();
  else focusComposer();
};

export type BesideState = {
  /** What is open, in a column or as a page. */
  what?: Beside;
  /** The room has no width for a column beside it: it would cover the room. */
  page: boolean;
  /** A message opened from it takes its place, and Back brings it again. */
  makesWay: boolean;
  /** Opens one; pressed again, its button closes it. */
  toggle: (which: Beside) => void;
  /** Closes it and gives the keyboard back. */
  close: () => void;
  /** Shows a message where it stands in the room, or in its thread. */
  open: (eventId: string, threadRootId?: string) => void;
};

type Place = {
  roomId: string;
  /** The room's width, timeline and column together. */
  roomWidth: number;
  /** The room shows its call, with or without the chat. */
  call: boolean;
  /** The call's chat is open: the column takes its place. */
  chat: boolean;
};

/**
 * The mentions or the pins beside the room, as its address has them, and the
 * switches for them. Where no column fits, the same address shows a page
 * over the room, with a step back of its own.
 */
export const useBeside = ({ roomId, roomWidth, call, chat }: Place): BesideState => {
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { navigateRoom } = useRoomNavigate();
  const [chatOpen, setChatOpen] = useAtom(callChatAtom);
  const screen = useScreenSizeContext();
  const what = besideOf(params);
  // The chat of a call has a width of its own, and gives it to the column.
  const fits = chat
    ? screen === ScreenSize.Desktop
    : screen !== ScreenSize.Mobile && sideSearchFits(roomWidth);
  const page = !fits;
  const covers = !!what && page;
  const makesWay = !fits || call;

  // A jump that comes from elsewhere (a notification, a link) shows its
  // message, not the page over it.
  useLayoutEffect(() => {
    if (!covers) return undefined;
    return coverRoom();
  }, [covers]);

  const closing = useRef(false);
  useLayoutEffect(() => {
    if (what || !closing.current) return;
    closing.current = false;
    giveFocusBack();
  }, [what]);

  // What the last press asked for, also while it is not drawn yet: a press
  // right after it goes by that.
  const asked = useRef(what);
  useLayoutEffect(() => {
    asked.current = what;
  }, [what, location.key]);
  const go = (next: Beside | undefined) => {
    const before = asked.current;
    asked.current = next;
    opened = !!next;
    if (next) {
      closing.current = false;
      // One closed a moment ago may still be on the screen: its keys work again.
      document.querySelector<HTMLElement>('[data-beside]:not([inert])')?.focus();
    }
    const state = location.state as PageState;
    if (!next && page && state?.besideOpened) {
      navigate(-1);
      return;
    }
    navigate(
      { pathname: location.pathname, search: `?${withBeside(addressParams(), next).toString()}` },
      fits || before ? { replace: true, state } : { state: { besideOpened: true } }
    );
  };

  // The chat asked for while the list stands in its place, or where it is to
  // go: the chat shows.
  const chatBefore = useRef(chatOpen);
  const chatForMessage = useRef(false);
  useEffect(() => {
    const was = chatBefore.current;
    chatBefore.current = chatOpen;
    if (!call || was || !chatOpen) return;
    if (chatForMessage.current) chatForMessage.current = false;
    else if (what) go(undefined);
  });

  return {
    what,
    page,
    makesWay,
    toggle: (which) => go(asked.current === which ? undefined : which),
    close: () => {
      closing.current = true;
      go(undefined);
    },
    open: (eventId, threadRootId) => {
      const kept = new URLSearchParams(sideSearchCarried(`?${addressParams().toString()}`));
      if (call && !chatOpen) {
        chatForMessage.current = true;
        setChatOpen(true);
      }
      // A column keeps the keyboard, on the row it was opened from.
      if (makesWay) closing.current = true;
      navigateRoom(roomId, eventId, undefined, threadRootId, {
        search: (makesWay ? withBeside(kept) : kept).toString(),
      });
    },
  };
};
