import { ChildNode, isTag, isText } from 'domhandler';

/** The attributes of the code element that a `pre` element begins with, if it does. */
export const codeBlockAttribs = ([first]: ChildNode[]): Record<string, string> | undefined =>
  first && isTag(first) && first.name === 'code' ? first.attribs : undefined;

/** The text in these nodes, with their line breaks. */
export const extractTextFromChildren = (children: ChildNode[]): string =>
  children
    .map((node) => {
      if (isText(node)) return node.data;
      if (!isTag(node)) return '';
      return node.name === 'br' ? '\n' : extractTextFromChildren(node.children);
    })
    .join('');

/** Why a part is a spoiler, empty when its sender did not say; undefined for any other node. */
export const spoilerReason = (node: ChildNode): string | undefined =>
  isTag(node) && node.name === 'span' ? node.attribs['data-mx-spoiler'] : undefined;
