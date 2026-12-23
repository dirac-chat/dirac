// Reading the nodes that html-react-parser hands to a `replace` callback.
// They are domhandler nodes it has made its own, so `instanceof Element`
// holds for them; nodes straight from `htmlToDOM` are not, and need `isTag`.

import { Element, DOMNode } from 'html-react-parser';
import type { ChildNode } from 'domhandler';

/** The text of nodes, with a line break for each `br`. */
export const extractTextFromChildren = (nodes: ChildNode[]): string => {
  let text = '';

  nodes.forEach((node) => {
    if (node.type === 'text') {
      text += node.data;
    } else if (node instanceof Element && node.children) {
      text += node.name === 'br' ? '\n' : extractTextFromChildren(node.children);
    }
  });

  return text;
};

/** The attributes of a code block's `code` element, when its first child is one. */
export const codeBlockAttribs = (children: ChildNode[]): Record<string, string> | undefined => {
  const code = children[0];
  return code instanceof Element && code.name === 'code' ? code.attribs : undefined;
};

/** The code blocks of a message, in their order. */
export type CodeBlocks = { nodes: ChildNode[]; parts: { language: string; code: string }[] };

const codeBlocksOf = new WeakMap<ChildNode, CodeBlocks>();

/** The code blocks of the message a node is in, itself among them when it is one. */
export const codeBlocksAround = (node: ChildNode): CodeBlocks => {
  let first = node;
  while (first.parent) first = first.parent as ChildNode;
  while (first.prev) first = first.prev;
  const known = codeBlocksOf.get(first);
  if (known) return known;

  const blocks: CodeBlocks = { nodes: [], parts: [] };
  const visit = (current: ChildNode) => {
    if (!(current instanceof Element)) return;
    if (current.name !== 'pre') {
      current.children.forEach(visit);
      return;
    }
    blocks.nodes.push(current);
    blocks.parts.push({
      language: codeBlockAttribs(current.children)?.class?.replace(/^language-/, '') ?? '',
      code: extractTextFromChildren(current.children),
    });
  };
  for (let top: ChildNode | null = first; top; top = top.next) visit(top);
  codeBlocksOf.set(first, blocks);
  return blocks;
};

/** A spoiler's reason (empty when it gives none), or undefined for anything but a spoiler. */
export const spoilerReason = (node: DOMNode): string | undefined =>
  node instanceof Element && node.name === 'span' && 'data-mx-spoiler' in node.attribs
    ? node.attribs['data-mx-spoiler']
    : undefined;
