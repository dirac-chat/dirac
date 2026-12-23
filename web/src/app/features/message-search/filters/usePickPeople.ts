import { useEffect, useMemo, useRef, useState } from 'react';
import { useAccount, useCommand, useStreamItem } from '../../../../backend/hooks';
import { Member, SuggestKind, Suggestions, UserRef } from '../../../../backend/protocol.gen';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { useKeptRead } from '../../../hooks/useKeptRead';
import { userIdName } from '../../../hooks/useMembers';
import { useRoomSummary } from '../../../hooks/useRooms';
import { compareNames } from '../../../utils/unicode';
import { stampKey, useSearchIndexState } from '../searchIndex';
import { Person, keepOrder, matching } from './pickOrder';

export type PeopleKind = Exclude<SuggestKind, 'domains'>;

/** How long a box waits for the newest order before it shows the last one. */
const PATIENCE = 300;
/** How long typing rests before the backend is asked for the words. */
const TYPING = 200;
const MOST = 100;

/** What was typed, once the typing has paused. */
const usePaused = (value: string, ms: number): string => {
  const [paused, setPaused] = useState(value);
  useEffect(() => {
    if (value === paused) return undefined;
    const timer = setTimeout(() => setPaused(value), ms);
    return () => clearTimeout(timer);
  }, [value, paused, ms]);
  return paused;
};

/** Whether `PATIENCE` is over for `what`. */
export const useWaited = (what: string): boolean => {
  const [waited, setWaited] = useState<string>();
  useEffect(() => {
    const timer = setTimeout(() => setWaited(what), PATIENCE);
    return () => clearTimeout(timer);
  }, [what]);
  return waited === what;
};

/**
 * What the backend suggests for the words, kept for the next time the box
 * opens. Until other rooms or words are answered (`ready`), the answer is the
 * last one: what a box shows stays. It is `waiting` before the first one.
 */
export const useSuggestions = (kind: SuggestKind, rooms: string[], asked: string) => {
  const command = useCommand();
  const account = useAccount();
  const words = usePaused(asked.trim(), TYPING);
  const read = useKeptRead({
    view: ['search.suggest', account, kind, rooms, words],
    revision: stampKey(useSearchIndexState()),
    read: () => command('search.suggest', { kind, rooms, query: words, limit: MOST }),
    enabled: rooms.length > 0,
  });
  const waited = useWaited('opened');
  const ready = read.current || !!read.error || rooms.length === 0 || (waited && !!read.data);
  const last = useRef<{ answer?: Suggestions; any: boolean }>({ any: false });
  if (ready) last.current = { answer: read.data ?? last.current.answer, any: true };
  const { answer, any } = last.current;
  return { answer, ready, waiting: !any, failed: !!read.error, words };
};

/** An order that nothing on screen moves in while the box is open. */
export const useSteadyOrder = <T>(items: readonly T[], keyOf: (item: T) => string): T[] => {
  const shown = useRef<string[]>([]);
  return useMemo(() => {
    const byKey = new Map(items.map((item) => [keyOf(item), item]));
    shown.current = keepOrder(shown.current, [...byKey.keys()]);
    return shown.current.flatMap((key) => byKey.get(key) ?? []);
    // `keyOf` only reads a field.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [items]);
};

const none: string[] = [];

/**
 * The people a filter can name: from the backend whoever wrote, was mentioned
 * or reacted lately, and from the client the members of the only room
 * searched, or else of the room beside. Nothing here asks a server for them.
 */
export const usePickPeople = (
  kind: PeopleKind,
  scope: string[],
  asked: string,
  /** The room whose members are offered as well, and they. */
  roomId: string | undefined,
  members: readonly Member[],
  /** Whether all of them are known: whoever is missing left. */
  complete: boolean
) => {
  const account = useAccount();
  const own = useStreamItem('accounts', {}, undefined, account ?? '');
  const room = useRoomSummary(roomId ?? '');
  const only = scope.length === 1;
  const ignored = useIgnoredUsers();
  const lately = useSuggestions(kind, scope, '');
  const typed = useSuggestions(kind, scope, asked);

  // Whom an answer named: also for those chosen, who may be in no later one.
  const met = useRef(new Map<string, UserRef>());
  [lately.answer, typed.answer].forEach((answer) =>
    answer?.people?.forEach((one) => met.current.set(one.userId, one))
  );
  const byId = useMemo(() => new Map(members.map((one) => [one.userId, one])), [members]);
  const personOf = useMemo(
    () =>
      (userId: string): Person => {
        const member = byId.get(userId);
        const known = met.current.get(userId) ?? (userId === account ? own : undefined);
        const here = member?.membership === 'joined' ? member : undefined;
        // Of several rooms, nobody left all.
        const gone = member
          ? member.membership === 'left' || member.membership === 'banned'
          : complete;
        let says: string | undefined;
        if (userId === account) says = 'You';
        else if (ignored.includes(userId)) says = 'Blocked';
        else if (only && gone) says = 'Left';
        return {
          userId,
          name:
            here?.displayName || known?.displayName || member?.displayName || userIdName(userId),
          avatarUrl: here ? here.avatarUrl : known?.avatarUrl ?? member?.avatarUrl,
          says,
        };
      },
    // Whom a new answer named is told anew.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [byId, complete, only, account, own, ignored, lately.answer, typed.answer]
  );

  const inRoom = useSteadyOrder(
    useMemo(
      () =>
        members
          .filter((one) => one.membership === 'joined')
          .map((one) => personOf(one.userId))
          .sort((a, b) => compareNames(a.name, b.name) || a.userId.localeCompare(b.userId)),
      [members, personOf]
    ),
    (one) => one.userId
  );
  // Who was active first stands above the others of the room. Whoever is
  // active only while the box is open stays where they are.
  const above = useRef<string[]>([]);
  const ids = lately.answer?.items ?? none;
  if (above.current.length === 0) above.current = ids;
  else {
    const among = new Set([...above.current, ...inRoom.map((one) => one.userId)]);
    const added = ids.filter((userId) => !among.has(userId));
    if (added.length > 0) above.current = [...above.current, ...added];
  }

  // Until the words typed last are answered, those found before that fit.
  const found = useRef<string[]>([]);
  if (typed.ready && typed.answer && typed.words) found.current = typed.answer.items;
  const texts = (one: Person) => [one.name, one.userId];
  return {
    you: personOf(account ?? ''),
    lately: above.current.map(personOf),
    room: inRoom,
    roomName: room?.name,
    more: asked.trim() ? matching(found.current.map(personOf), asked, texts) : [],
    waiting: lately.waiting,
    looking: !!asked.trim() && (typed.words !== asked.trim() || !typed.ready),
    failed: lately.failed || typed.failed,
    personOf,
  };
};
