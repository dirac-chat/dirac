import { ChildNode, isTag, isText } from 'domhandler';

/** The attributes of the code element among what a `pre` element holds, if there is one. */
export const codeBlockAttribs = (children: ChildNode[]): Record<string, string> | undefined =>
  children.filter(isTag).find(({ name }) => name === 'code')?.attribs;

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
