import { useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { useAccount, useCommand, useStreamItem } from '../../../../backend/hooks';
import { Member, SuggestKind, Suggestions, UserRef } from '../../../../backend/protocol.gen';
import { useIgnoredUsers } from '../../../hooks/useIgnoredUsers';
import { keptReadKey, latestOfView, useKeptRead } from '../../../hooks/useKeptRead';
import { userIdName } from '../../../hooks/useMembers';
import { useRoomSummary } from '../../../hooks/useRooms';
import { stampKey, useSearchIndexState } from '../searchIndex';
import { Person, Run, added, keepOrder, matching, runsWith } from './pickOrder';

export type PeopleKind = Exclude<SuggestKind, 'domains'>;

/** Whose members a box offers beside what the backend suggests, while it is open. */
export type Beside = {
  roomId?: string;
  members: readonly Member[];
  /** Whether all of them are known: whoever is missing left. */
  complete: boolean;
};

/** How long the emoji of a rooms' words are waited for before others show. */
const PATIENCE = 300;
/** How long the backend reads for the first part of an answer, and for each later one. */
const FIRST_PART = 120;
const NEXT_PART = 1000;
/** How long an answer got ready ahead is not asked for again. */
const AHEAD_FRESH = 30_000;
/** How long the boxes can be opened before their lists are got ready. */
const RESTED = 200;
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
 * opens. It comes in parts where the backend has much to read: each adds to
 * what there is, until the whole answer takes its place. Until other rooms or
 * words are answered (`ready`), the answer is the last one: what a box shows
 * stays. It is `waiting` before anything is known.
 *
 * Asked `ahead` of a box, it is one part, which the box goes on from: the
 * rest is read for nobody.
 */
export const useSuggestions = (
  kind: SuggestKind,
  rooms: string[],
  asked: string,
  /** Asked before the box is open, which asks again for the newest: whether to do so yet. */
  ahead?: { now: boolean }
) => {
  const command = useCommand();
  const account = useAccount();
  const client = useQueryClient();
  const words = usePaused(asked.trim(), TYPING);
  const view = useMemo(
    () => ['search.suggest', account, kind, rooms, words],
    [account, kind, rooms, words]
  );
  const revision = stampKey(useSearchIndexState());
  const read = useKeptRead<Suggestions>({
    view,
    revision,
    read: async (tell) => {
      // By an open box, and not only by what gets its list ready.
      const wanted = () =>
        !!client
          .getQueryCache()
          .find({ queryKey: keptReadKey(view, revision) })
          ?.observers.some((one) => one.options.staleTime !== AHEAD_FRESH);
      let known = latestOfView<Suggestions>(client, view);
      const ask = (patienceMs: number) =>
        command('search.suggest', {
          kind,
          rooms,
          query: words,
          limit: MOST,
          patienceMs,
          ahead: !!ahead,
        });
      let answer = await ask(FIRST_PART);
      while (answer.partial) {
        known = added(answer, known);
        // Closed meanwhile, or not open yet: what is known serves the next time.
        if (!wanted()) return known;
        if (known.items.length > 0) tell(known);
        // eslint-disable-next-line no-await-in-loop
        answer = await ask(NEXT_PART);
      }
      return answer;
    },
    enabled: rooms.length > 0 && (ahead?.now ?? true),
    fresh: ahead ? AHEAD_FRESH : undefined,
  });
  // A part with nothing in it does not say that there is nothing.
  const told = !!read.data && !(read.data.partial && read.data.items.length === 0);
  const ready = told || !!read.error || rooms.length === 0;
  const last = useRef<{ answer?: Suggestions; any: boolean }>({ any: false });
  if (ready) last.current = { answer: read.data ?? last.current.answer, any: true };
  const { answer, any } = last.current;
  return {
    answer,
    ready,
    waiting: !any,
    /** More may come for these words. */
    reading: read.refreshing || !ready,
    failed: !!read.error,
    words,
  };
};

/**
 * Has the backend get ready what a box will ask for, before it is opened. Not
 * at once: whoever types a search right away does not wait behind it.
 */
export const useSuggestionsReady = (kind: SuggestKind, rooms: string[]) => {
  const [now, setNow] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setNow(true), RESTED);
    return () => clearTimeout(timer);
  }, []);
  useSuggestions(kind, rooms, '', { now });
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
  { roomId, members, complete }: Beside,
  /** The rows on screen now, by key, those that stand on top (`top`) among them. */
  inSight: () => string[],
  top: readonly string[] = none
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
          .sort((a, b) => a.name.localeCompare(b.name) || a.userId.localeCompare(b.userId)),
      [members, personOf]
    ),
    (one) => one.userId
  );
  // Who was active first, then the others of the room: in this order as far
  // as it does not move what is on screen.
  const ids = lately.answer?.items ?? none;
  const shown = useRef<{ from?: unknown[]; runs: Run[]; named: boolean }>({
    runs: [],
    named: false,
  });
  // "Mentions you" is a filter of its own: there oneself is one of the room.
  const aside = kind === 'mentioned' ? top : [account, ...top];
  if (shown.current.from?.[0] !== ids || shown.current.from[1] !== inRoom) {
    const runs = runsWith(
      shown.current.runs,
      ids,
      inRoom.map((one) => one.userId),
      // Words typed show another list: this one can be put in order.
      asked.trim() ? none : inSight().filter((userId) => !aside.includes(userId))
    );
    shown.current = { ...shown.current, from: [ids, inRoom], runs };
  }
  // A heading that shows while the others are waited for stays.
  if (lately.waiting) shown.current.named = true;

  // Until the words typed last are answered, those found before that fit.
  const found = useRef<{ words: string; ids: string[] }>({ words: '', ids: [] });
  if (typed.ready && typed.answer && typed.words) {
    const before = found.current.words === typed.words ? found.current.ids : none;
    found.current = { words: typed.words, ids: keepOrder(before, typed.answer.items) };
  }
  const texts = (one: Person) => [one.name, one.userId];
  return {
    you: personOf(account ?? ''),
    runs: shown.current.runs.map((run) => ({
      lately: run.lately,
      people: run.ids.map(personOf),
    })),
    roomName: room?.name,
    named: shown.current.named,
    more: asked.trim() ? matching(found.current.ids.map(personOf), asked, texts) : [],
    waiting: lately.waiting,
    /** Nobody but oneself can be shown yet. */
    coming: lately.waiting && !asked.trim() && inRoom.length === 0,
    looking: !!asked.trim() && (typed.words !== asked.trim() || typed.reading),
    failed: lately.failed || typed.failed,
    personOf,
  };
};
