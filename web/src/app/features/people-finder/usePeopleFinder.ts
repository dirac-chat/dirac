import { useMemo, useState } from 'react';
import { useAccount, useCommand } from '../../../backend/hooks';
import { useIgnoredUsers } from '../../hooks/useIgnoredUsers';
import { useKeptRead } from '../../hooks/useKeptRead';
import { useRoomList } from '../../hooks/useRooms';
import { getMxIdServer } from '../../utils/matrix';
import { reasonOf } from '../preferences/useAct';
import {
  MOST_PEOPLE,
  Person,
  addressIn,
  canLookUp,
  findPeople,
  knownPeople,
  peopleInAnswer,
  personOf,
  wordsOf,
} from './people';

/** An answer of the server is good for this long when the same words are looked for again. */
const FRESH = 5 * 60_000;

/** Whom the typed words can mean, and the way to ask the own server for more. */
export type Finder = {
  typed: string;
  type: (text: string) => void;
  server: string;
  /** The person a whole address names. */
  address: Person | undefined;
  /** Those known here. */
  known: Person[];
  /** Those the server told of beside them; undefined until it was asked. */
  others: Person[] | undefined;
  /** Asks the server for the typed words; absent where there is nothing to ask. */
  lookUp: (() => void) | undefined;
  looking: boolean;
  /** Why the server's answer did not come. */
  problem: string | undefined;
};

/**
 * Finds people by name or address. Those known come from the list of rooms on
 * the device; the server is asked only through `lookUp`.
 */
export const usePeopleFinder = (): Finder => {
  const own = useAccount();
  const command = useCommand();
  const rooms = useRoomList();
  const blocked = useIgnoredUsers();
  const [typed, setTyped] = useState('');
  const [asked, setAsked] = useState<string>();

  const everyone = useMemo(() => knownPeople(rooms, own, blocked), [rooms, own, blocked]);
  const userId = addressIn(typed);
  const address = useMemo(
    () => userId && (everyone.find((one) => one.userId === userId) ?? personOf({ userId })),
    [userId, everyone]
  );
  const known = useMemo(
    () => (userId ? [] : findPeople(everyone, typed).slice(0, MOST_PEOPLE)),
    [everyone, typed, userId]
  );

  const words = wordsOf(typed);
  const answers = asked !== undefined && asked === words;
  const { data, refreshing, error, refetch } = useKeptRead({
    view: [own, 'people-here', answers ? words : ''],
    enabled: answers,
    fresh: FRESH,
    read: async () =>
      peopleInAnswer(
        await command('raw.request', {
          method: 'POST',
          path: '/_matrix/client/v3/user_directory/search',
          body: { search_term: words, limit: 20 },
        })
      ),
  });
  const others = useMemo(() => {
    if (!answers || !data) return undefined;
    const shown = new Set([own, ...known.map((one) => one.userId)]);
    return data.filter((one) => !shown.has(one.userId));
  }, [answers, data, own, known]);

  const failed = answers && !refreshing && error !== undefined && data === undefined;
  const looking = answers && refreshing && data === undefined;
  const offered = canLookUp(typed) && (!answers || failed || looking);
  return {
    typed,
    type: (text) => {
      setTyped(text);
      if (wordsOf(text) !== asked) setAsked(undefined);
    },
    server: getMxIdServer(own) ?? own,
    address: address || undefined,
    known,
    others,
    lookUp: offered
      ? () => {
          if (looking) return;
          if (answers) refetch();
          else setAsked(words);
        }
      : undefined,
    looking,
    problem: failed ? reasonOf(error) : undefined,
  };
};
