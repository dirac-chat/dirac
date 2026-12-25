import { useCallback, useEffect, useRef } from 'react';
import { Editor, Element, Transforms } from 'slate';
import { HistoryEditor } from 'slate-history';
import { useCommand } from '../../../../backend/hooks';
import { rememberMentionServers } from '../mentionServers';
import { BlockType } from '../types';

type Servers = { list?: string[]; asked: Promise<string[] | undefined> };

/** Gives the mentions of a room in the message box the servers that can find it, as no step of its own. */
const nameServers = (editor: Editor, roomId: string, viaServers: string[]) => {
  rememberMentionServers(roomId, viaServers);
  HistoryEditor.withoutSaving(editor as HistoryEditor, () => {
    const mentions = Array.from(
      Editor.nodes(editor, {
        at: [],
        voids: true,
        match: (node) =>
          Element.isElement(node) &&
          node.type === BlockType.Mention &&
          node.id === roomId &&
          !node.viaServers,
      })
    );
    mentions.forEach(([, at]) => Transforms.setNodes(editor, { viaServers }, { at }));
  });
};

/**
 * The servers that can find rooms without an address, asked for while they
 * are offered and once for each. The function gives those of a room that is
 * taken; when they are still on their way, its mentions get them later.
 */
export const useRoomServers = (editor: Editor, offered: string[]) => {
  const command = useCommand();
  const known = useRef(new Map<string, Servers>());

  const ask = useCallback(
    (roomId: string): Servers => {
      const before = known.current.get(roomId);
      if (before) return before;
      const servers: Servers = {
        asked: command('room.via', { roomId }).then(
          (list) => {
            servers.list = list;
            return list;
          },
          () => {
            // Asked for again when it is needed again.
            known.current.delete(roomId);
            return undefined;
          }
        ),
      };
      known.current.set(roomId, servers);
      return servers;
    },
    [command]
  );

  const ids = offered.join('\n');
  useEffect(() => {
    if (ids) ids.split('\n').forEach(ask);
  }, [ids, ask]);

  return useCallback(
    (roomId: string): string[] | undefined => {
      const { list, asked } = ask(roomId);
      if (list) return list.length > 0 ? list : undefined;
      asked.then((later) => {
        if (later && later.length > 0) nameServers(editor, roomId, later);
      });
      return undefined;
    },
    [ask, editor]
  );
};
