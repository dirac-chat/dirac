import { useCallback, useMemo } from 'react';
import { useAlive } from './useAlive';
import { KeptRead, useKeptRead } from './useKeptRead';
import { StateEvent } from '../../types/matrix/room';
import { useAccount, useCommand, useSignIn, useStreamItem } from '../../backend/hooks';

type CanonicalAliasContent = {
  alias?: string;
  alt_aliases?: string[];
};

const TYPE = StateEvent.RoomCanonicalAlias;

/** The main address of a room and every address the room publishes. */
export const usePublishedAliases = (roomId: string): [string | undefined, string[]] => {
  const event = useStreamItem('roomState', { roomId, type: TYPE }, useAccount(), '');
  const aliasContent = event?.content as CanonicalAliasContent | undefined;

  const canonicalAlias = aliasContent?.alias;

  const publishedAliases = useMemo(() => {
    const aliases: string[] = [];
    if (typeof aliasContent?.alias === 'string') {
      aliases.push(aliasContent.alias);
    }
    aliasContent?.alt_aliases?.forEach((alias) => {
      if (typeof alias === 'string') {
        aliases.push(alias);
      }
    });
    return aliases;
  }, [aliasContent]);

  return [canonicalAlias, publishedAliases];
};

/**
 * Changes the published addresses of a room. The change is made to the
 * event as the room has it at that moment, not to a copy that may be stale.
 */
const useChangeCanonicalAlias = (roomId: string) => {
  const command = useCommand();
  return useCallback(
    async (change: (content: CanonicalAliasContent) => CanonicalAliasContent) => {
      const [stored] = await command('room.getState', { roomId, type: TYPE, stateKey: '' });
      const content = (stored as { content?: CanonicalAliasContent } | undefined)?.content ?? {};
      await command('room.setState', {
        roomId,
        type: TYPE,
        stateKey: '',
        content: change(content),
      });
    },
    [command, roomId]
  );
};

export const useSetMainAlias = (roomId: string): ((alias: string | undefined) => Promise<void>) => {
  const changeAlias = useChangeCanonicalAlias(roomId);
  return useCallback(
    (alias: string | undefined) =>
      changeAlias((content) => {
        const altAliases: string[] = [];
        if (content.alias && content.alias !== alias) {
          altAliases.push(content.alias);
        }
        content.alt_aliases?.forEach((a) => {
          if (a !== alias) {
            altAliases.push(a);
          }
        });
        return alias ? { alias, alt_aliases: altAliases } : { alt_aliases: altAliases };
      }),
    [changeAlias]
  );
};

export const usePublishUnpublishAliases = (
  roomId: string
): {
  publishAliases: (aliases: string[]) => Promise<void>;
  unpublishAliases: (aliases: string[]) => Promise<void>;
} => {
  const changeAlias = useChangeCanonicalAlias(roomId);
  const publishAliases = useCallback(
    (aliases: string[]) =>
      changeAlias((content) => {
        const altAliases = [...(content.alt_aliases ?? [])];
        aliases.forEach((alias) => {
          if (!altAliases.includes(alias)) {
            altAliases.push(alias);
          }
        });
        return { ...content, alt_aliases: altAliases };
      }),
    [changeAlias]
  );

  const unpublishAliases = useCallback(
    (aliases: string[]) =>
      changeAlias((content) => ({
        ...content,
        alt_aliases: (content.alt_aliases ?? []).filter((alias) => !aliases.includes(alias)),
      })),
    [changeAlias]
  );

  return {
    publishAliases,
    unpublishAliases,
  };
};

/**
 * The addresses the account's homeserver has for a room. The list stays on
 * screen while it is read again after an address is added or removed.
 */
export const useLocalAliases = (
  roomId: string
): {
  localAliases: KeptRead<string[]>;
  addLocalAlias: (alias: string) => Promise<void>;
  removeLocalAlias: (alias: string) => Promise<void>;
} => {
  const command = useCommand();
  const account = useAccount();
  const signIn = useSignIn();
  const alive = useAlive();

  const localAliases = useKeptRead({
    view: [account, signIn ?? null, 'room-aliases', roomId],
    read: useCallback(async () => {
      const answer = (await command('raw.request', {
        method: 'GET',
        path: `/_matrix/client/v3/rooms/${encodeURIComponent(roomId)}/aliases`,
      })) as { aliases?: string[] } | null;
      return answer?.aliases ?? [];
    }, [command, roomId]),
  });
  const { refetch } = localAliases;

  const addLocalAlias = useCallback(
    async (alias: string) => {
      await command('raw.request', {
        method: 'PUT',
        path: `/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`,
        body: { room_id: roomId },
      });
      if (alive()) await refetch();
    },
    [command, roomId, refetch, alive]
  );

  const removeLocalAlias = useCallback(
    async (alias: string) => {
      await command('raw.request', {
        method: 'DELETE',
        path: `/_matrix/client/v3/directory/room/${encodeURIComponent(alias)}`,
      });
      if (alive()) await refetch();
    },
    [command, refetch, alive]
  );

  return {
    localAliases,
    addLocalAlias,
    removeLocalAlias,
  };
};
