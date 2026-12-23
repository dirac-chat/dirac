import { useCallback, useMemo, useState } from 'react';
import { useAccount, useCommand, useStreamItems } from '../../../backend/hooks';
import type { UserRef } from '../../../backend/protocol.gen';
import { useBlockedMentionsKnown } from '../../hooks/useBlockedMentions';
import { useIgnoredUsersKnown } from '../../hooks/useIgnoredUsers';
import { hiddenUserMediaKey } from '../../state/hiddenMedia';
import { useFilteredMediaUsers, useSetMediaHidden } from '../../state/hooks/hiddenMedia';
import { getMxIdLocalPart } from '../../utils/matrix';
import { compareNames } from '../../utils/unicode';

/** What an account can keep from someone. */
export type PersonFlag = 'blocked' | 'media' | 'mentions';

export type Person = Record<PersonFlag, boolean> & {
  id: string;
  name: string;
  picture?: string;
};

/** The names and pictures the account's own list of rooms knows already. */
const useKnownPeople = (): Map<string, UserRef> => {
  const rooms = useStreamItems('rooms', {}, useAccount());
  return useMemo(() => {
    const known = new Map<string, UserRef>();
    rooms.forEach((room) => room.heroes.forEach((hero) => known.set(hero.userId, hero)));
    return known;
  }, [rooms]);
};

/**
 * Everyone the account blocks, whose media it hides or whose mentions stay
 * quiet. Someone let go of here stays in the list while it is open, so that
 * a slip can be taken back.
 */
export const usePeople = () => {
  const command = useCommand();
  const [blocked, blockedKnown] = useIgnoredUsersKnown();
  const quiet = useBlockedMentionsKnown();
  const media = useFilteredMediaUsers();
  const setMedia = useSetMediaHidden();
  const names = useKnownPeople();
  const [kept, setKept] = useState<string[]>([]);
  const [added, setAdded] = useState<string>();

  const people = useMemo(() => {
    const ids = [...new Set([...kept, ...blocked, ...(quiet ?? []), ...media])];
    const all = ids.map((id): Person => {
      const known = names.get(id);
      return {
        id,
        name: known?.displayName || getMxIdLocalPart(id) || id,
        picture: known?.avatarUrl,
        blocked: blocked.includes(id),
        media: media.includes(id),
        mentions: quiet?.includes(id) ?? false,
      };
    });
    // The one just added is where it was typed; the others by name.
    return all.sort((a, b) => {
      if (a.id === added || b.id === added) return a.id === added ? -1 : 1;
      return compareNames(a.name, b.name) || a.id.localeCompare(b.id);
    });
  }, [kept, added, blocked, quiet, media, names]);

  const set = useCallback(
    async (id: string, flag: PersonFlag, on: boolean) => {
      if (flag === 'media') setMedia({ type: on ? 'HIDE' : 'SHOW', key: hiddenUserMediaKey(id) });
      else if (flag === 'mentions') {
        await command('notifications.setBlockedMention', { userId: id, blocked: on });
      } else await command(on ? 'user.ignore' : 'user.unignore', { userIds: [id] });
    },
    [command, setMedia]
  );
  const change = useCallback(
    async (id: string, flag: PersonFlag, on: boolean) => {
      setKept((now) => (now.includes(id) ? now : [...now, id]));
      await set(id, flag, on);
    },
    [set]
  );
  /** Keeps something from someone not in the list yet, who then stands at its top. */
  const add = useCallback(
    async (id: string, flag: PersonFlag) => {
      await set(id, flag, true);
      setKept((now) => (now.includes(id) ? now : [...now, id]));
      setAdded(id);
    },
    [set]
  );

  return { people, known: blockedKnown && quiet !== undefined, change, add };
};
