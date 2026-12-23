import { Editor, Element } from 'slate';
import { BlockType } from './types';

/** The servers that can find a room, by the ID it was linked with. */
const known = new Map<string, string[]>();

export const rememberMentionServers = (roomId: string, servers: string[]) => {
  if (servers.length > 0) known.set(roomId, servers);
};

/**
 * Gives a mention that comes into the editor without the servers that can find
 * its room the ones named since. The history keeps a mention as it was picked,
 * which can be before they were named: undone and redone, it would lose them.
 */
export const withMentionServers = (editor: Editor): Editor => {
  const { apply } = editor;
  // eslint-disable-next-line no-param-reassign
  editor.apply = (operation) => {
    if (operation.type === 'insert_node') {
      const { node } = operation;
      if (Element.isElement(node) && node.type === BlockType.Mention && !node.viaServers) {
        const viaServers = known.get(node.id);
        if (viaServers) {
          apply({ ...operation, node: { ...node, viaServers } });
          return;
        }
      }
    }
    apply(operation);
  };
  return editor;
};
