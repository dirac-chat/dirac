/* eslint-disable no-param-reassign */
import { Descendant, Text } from 'slate';
import { htmlToDOM as parse } from 'html-react-parser';
import {
  ChildNode,
  Element,
  ParentNode,
  Text as TextNode,
  hasChildren,
  isText,
  isTag,
} from 'domhandler';

import { sanitizeCustomHtml } from '../../utils/sanitize';
import { BlockType, MarkType } from './types';
import {
  BlockQuoteElement,
  CodeBlockElement,
  CodeLineElement,
  EmoticonElement,
  HeadingElement,
  HeadingLevel,
  InlineElement,
  MentionElement,
  OrderedListElement,
  ParagraphElement,
  UnorderedListElement,
} from './slate';
import { createEmoticonElement, createMentionElement } from './utils';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from '../../plugins/matrix-to';
import { tryDecodeURIComponent } from '../../utils/dom';
import {
  escapeMarkdownInlineSequences,
  escapeMarkdownBlockSequences,
} from '../../plugins/markdown';

/** What to write for a part of the text, which may be the first of a line of its own. */
type ProcessTextCallback = (text: string, startsLine: boolean) => string;

/** Tags that stand on lines of their own. */
const BLOCK_TAG =
  /^(?:p|div|ul|ol|li|blockquote|h[1-6]|pre|hr|table|caption|thead|tbody|tr|details|summary)$/;

/** Among the pieces of a text: a line break, and the edge of a block, which ends a line if there is one. */
const LINE_BREAK = '\n';
const BLOCK_EDGE = '\r';

const getText = (node: ChildNode): string => {
  if (isText(node)) {
    return node.data;
  }
  if (isTag(node)) {
    return node.children.map((child) => getText(child)).join('');
  }
  return '';
};

const isBlock = (node: ChildNode | null): boolean =>
  !!node && isTag(node) && BLOCK_TAG.test(node.name);

const isCell = (node: ChildNode | null): boolean =>
  !!node && isTag(node) && /^t[dh]$/.test(node.name);

/** Whether a line starts or ends between a node and the one beside it, or the edge of its parent. */
const isLineEdge = (beside: ChildNode | null, parent: ParentNode | null): boolean => {
  if (beside) return isBlock(beside) || (isTag(beside) && beside.name === 'br');
  return !parent || !isTag(parent) || isBlock(parent);
};

const joinSourceLines = (text: string): string => text.replace(/[\r\n]+[^\S\u00a0]*/g, ' ');

/** The text as HTML shows it: a line break in the source is a space, and nothing at the edge of a line. */
const getShownText = ({ data, prev, next, parent }: TextNode): string => {
  if (!data.trim() && [prev, next].some((node) => isBlock(node) || isCell(node))) return '';
  let text = data;
  if (isLineEdge(prev, parent)) text = text.replace(/^[^\S\u00a0]*[\r\n][^\S\u00a0]*/, '');
  if (isLineEdge(next, parent)) {
    const trimmed = text.trimEnd();
    if (/[\r\n]/.test(text.slice(trimmed.length))) text = trimmed;
  }
  return joinSourceLines(text);
};

const getInlineNodeMarkType = (node: Element): MarkType | undefined => {
  if (node.name === 'b' || node.name === 'strong') {
    return MarkType.Bold;
  }

  if (node.name === 'i' || node.name === 'em') {
    return MarkType.Italic;
  }

  if (node.name === 'u') {
    return MarkType.Underline;
  }

  if (node.name === 's' || node.name === 'del' || node.name === 'strike') {
    return MarkType.StrikeThrough;
  }

  if (node.name === 'code') {
    if (node.parent && 'name' in node.parent && node.parent.name === 'pre') {
      return undefined; // Don't apply `Code` mark inside a <pre> tag
    }
    return MarkType.Code;
  }

  if (node.name === 'span' && node.attribs['data-mx-spoiler'] !== undefined) {
    return MarkType.Spoiler;
  }

  return undefined;
};

const getInlineMarkElement = (
  markType: MarkType,
  node: Element,
  getChild: (child: ChildNode) => InlineElement[]
): InlineElement[] => {
  const children = node.children.flatMap(getChild);
  const mdSequence = node.attribs['data-md'];
  if (mdSequence !== undefined) {
    children.unshift({ text: mdSequence });
    children.push({ text: mdSequence });
    return children;
  }
  children.forEach((child) => {
    if (Text.isText(child)) {
      child[markType] = true;
      const reason = node.attribs['data-mx-spoiler'];
      if (markType === MarkType.Spoiler && reason) child.spoilerReason = reason;
    }
  });
  return children;
};

const getInlineNonMarkElement = (node: Element): MentionElement | EmoticonElement | undefined => {
  if (node.name === 'img' && node.attribs['data-mx-emoticon'] !== undefined) {
    const { src, alt } = node.attribs;
    if (!src) return undefined;
    return createEmoticonElement(src, alt || 'Unknown Emoji');
  }
  if (node.name === 'a') {
    const href = tryDecodeURIComponent(node.attribs.href);
    if (typeof href !== 'string') return undefined;
    if (testMatrixTo(href)) {
      const userMention = parseMatrixToUser(href);
      if (userMention) {
        return createMentionElement(userMention, getText(node) || userMention, false);
      }
      const roomMention = parseMatrixToRoom(href);
      if (roomMention) {
        return createMentionElement(
          roomMention.roomIdOrAlias,
          getText(node) || roomMention.roomIdOrAlias,
          false,
          undefined,
          roomMention.viaServers
        );
      }
      const eventMention = parseMatrixToRoomEvent(href);
      if (eventMention) {
        return createMentionElement(
          eventMention.roomIdOrAlias,
          getText(node) || eventMention.roomIdOrAlias,
          false,
          eventMention.eventId,
          eventMention.viaServers
        );
      }
    }
  }
  return undefined;
};

/** The lines of code, without the empty ones around it, but with its first line's indentation. */
const getCodeLines = (node: Element): string[] =>
  getText(node)
    .replace(/^(?:[^\S\n]*\n)+/, '')
    .trimEnd()
    .split('\n');

const getInlineElement = (node: ChildNode, processText: ProcessTextCallback): InlineElement[] => {
  if (isText(node)) {
    const text = getShownText(node);
    return text ? [{ text: processText(text, isLineEdge(node.prev, node.parent)) }] : [];
  }

  if (isTag(node)) {
    const getChildren = () =>
      node.children.flatMap((child) => getInlineElement(child, processText));

    if (node.name === 'br') return [{ text: LINE_BREAK }];
    if (node.name === 'pre') {
      return getCodeLines(node).flatMap((text) => [
        { text: BLOCK_EDGE },
        { text: processText(text, false) },
        { text: BLOCK_EDGE },
      ]);
    }
    if (BLOCK_TAG.test(node.name)) {
      return [{ text: BLOCK_EDGE }, ...getChildren(), { text: BLOCK_EDGE }];
    }
    // The cells of a row, one after the other.
    if (isCell(node)) {
      const before = node.prev && isText(node.prev) ? node.prev.prev : node.prev;
      return before ? [{ text: ' ' }, ...getChildren()] : getChildren();
    }

    const markType = getInlineNodeMarkType(node);
    if (markType) {
      return getInlineMarkElement(markType, node, (child) => {
        if (markType !== MarkType.Code) return getInlineElement(child, processText);
        if (isTag(child) && child.name === 'br') return [{ text: LINE_BREAK }];
        return [{ text: joinSourceLines(getText(child)) }];
      });
    }

    const inlineNode = getInlineNonMarkElement(node);
    if (inlineNode) return [inlineNode];

    if (node.name === 'a') {
      return [{ text: '[' }, ...getChildren(), { text: `](${node.attribs.href})` }];
    }

    return getChildren();
  }

  return [];
};

/** What stands in these nodes, line by line. */
const getLines = (nodes: ChildNode[], processText: ProcessTextCallback): InlineElement[][] => {
  const lines: InlineElement[][] = [];
  let line: InlineElement[] = [];

  nodes
    .flatMap((node) => getInlineElement(node, processText))
    .forEach((element) => {
      const text = Text.isText(element) ? element.text : undefined;
      if (text === LINE_BREAK) line.push({ text: '' });
      else if (text !== BLOCK_EDGE) {
        line.push(element);
        return;
      }
      if (line.length > 0) lines.push(line);
      line = [];
    });
  if (line.length > 0) lines.push(line);
  return lines;
};

/** The same, and one empty line for nothing. */
const getLinesOfBlock = (block: Element, processText: ProcessTextCallback): InlineElement[][] => {
  const lines = getLines(block.children, processText);
  return lines.length > 0 ? lines : [[{ text: '' }]];
};

const parseBlockquoteNode = (
  node: Element,
  processText: ProcessTextCallback
): BlockQuoteElement[] | ParagraphElement[] => {
  const quoteLines = getLinesOfBlock(node, processText);

  const mdSequence = node.attribs['data-md'];
  if (mdSequence !== undefined) {
    return quoteLines.map((lineChildren) => ({
      type: BlockType.Paragraph,
      children: [{ text: `${mdSequence} ` }, ...lineChildren],
    }));
  }

  return [
    {
      type: BlockType.BlockQuote,
      children: quoteLines.map((lineChildren) => ({
        type: BlockType.QuoteLine,
        children: lineChildren,
      })),
    },
  ];
};
const parseCodeBlockNode = (node: Element): CodeBlockElement[] | ParagraphElement[] => {
  const codeLines = getCodeLines(node);

  const mdSequence = node.attribs['data-md'];
  if (mdSequence !== undefined) {
    const pLines = codeLines.map<ParagraphElement>((text) => ({
      type: BlockType.Paragraph,
      children: [{ text }],
    }));
    const childCode = node.children[0];
    const attribs =
      isTag(childCode) && childCode.tagName === 'code' ? childCode.attribs : undefined;
    const languageClass = attribs?.class;
    const customLabel = attribs?.['data-label'];
    const prefix = {
      text: `${mdSequence}${customLabel ?? languageClass?.replace('language-', '') ?? ''}`,
    };
    const suffix = { text: mdSequence };
    return [
      { type: BlockType.Paragraph, children: [prefix] },
      ...pLines,
      { type: BlockType.Paragraph, children: [suffix] },
    ];
  }

  return [
    {
      type: BlockType.CodeBlock,
      children: codeLines.map<CodeLineElement>((text) => ({
        type: BlockType.CodeLine,
        children: [{ text }],
      })),
    },
  ];
};
/** What stands before an item of a list that was typed with this first marker. */
const listMarker = (first: string, index: number): string => {
  if (/^[*-]$/.test(first)) return first;
  if (/^\d+$/.test(first)) return `${Number(first) + index}.`;
  // Roman numerals are typed as the one they start with, and letters end at z.
  if (/^i$/i.test(first)) return `${first}.`;
  const last = first < 'a' ? 'Z' : 'z';
  return `${String.fromCharCode(Math.min(first.charCodeAt(0) + index, last.charCodeAt(0)))}.`;
};
const parseListNode = (
  node: Element,
  processText: ProcessTextCallback
): OrderedListElement[] | UnorderedListElement[] | ParagraphElement[] => {
  const listLines = node.children.flatMap((child) =>
    isTag(child) && child.name === 'li'
      ? getLinesOfBlock(child, processText)
      : getLines([child], processText)
  );
  if (listLines.length === 0) listLines.push([{ text: '' }]);

  const mdSequence = node.attribs['data-md'];
  if (mdSequence !== undefined) {
    const prefix = mdSequence || '-';
    return listLines.map((lineChildren, index) => ({
      type: BlockType.Paragraph,
      children: [{ text: `${listMarker(prefix, index)} ` }, ...lineChildren],
    }));
  }

  if (node.name === 'ol') {
    return [
      {
        type: BlockType.OrderedList,
        children: listLines.map((lineChildren) => ({
          type: BlockType.ListItem,
          children: lineChildren,
        })),
      },
    ];
  }

  return [
    {
      type: BlockType.UnorderedList,
      children: listLines.map((lineChildren) => ({
        type: BlockType.ListItem,
        children: lineChildren,
      })),
    },
  ];
};
const parseHeadingNode = (
  node: Element,
  processText: ProcessTextCallback
): HeadingElement | ParagraphElement => {
  // A heading is one line.
  const children = getLinesOfBlock(node, processText).flatMap((lineChildren, index) =>
    index === 0 ? lineChildren : [{ text: ' ' }, ...lineChildren]
  );

  const headingMatch = node.name.match(/^h([123456])$/);
  const [, g1AsLevel] = headingMatch ?? ['h3', '3'];
  const level = parseInt(g1AsLevel, 10);

  const mdSequence = node.attribs['data-md'];
  if (mdSequence !== undefined) {
    return {
      type: BlockType.Paragraph,
      children: [{ text: `${mdSequence} ` }, ...children],
    };
  }

  return {
    type: BlockType.Heading,
    level: (level <= 3 ? level : 3) as HeadingLevel,
    children,
  };
};

export const domToEditorInput = (
  domNodes: ChildNode[],
  processText: (text: string) => string,
  processLineStartText: (text: string) => string
): Descendant[] => {
  const children: Descendant[] = [];
  const processPart: ProcessTextCallback = (text) => processText(text);
  // The first part of a line may start as a block of Markdown does, which needs escaping.
  const processLinePart: ProcessTextCallback = (text, startsLine) =>
    startsLine ? processLineStartText(text) : processText(text);

  let held: ChildNode[] = [];
  const appendHeld = () => {
    getLines(held, processLinePart).forEach((line) => {
      children.push({ type: BlockType.Paragraph, children: line });
    });
    held = [];
  };

  domNodes.forEach((node) => {
    if (!isTag(node) || !/^(?:p|div|details|blockquote|pre|ol|ul|h[1-6])$/.test(node.name)) {
      held.push(node);
      return;
    }
    appendHeld();
    if (node.name === 'blockquote') {
      children.push(...parseBlockquoteNode(node, processPart));
    } else if (node.name === 'pre') {
      children.push(...parseCodeBlockNode(node));
    } else if (node.name === 'ol' || node.name === 'ul') {
      children.push(...parseListNode(node, processPart));
    } else if (/^h[1-6]$/.test(node.name)) {
      children.push(parseHeadingNode(node, processPart));
    } else if (hasChildren(node) && node.children.length > 0) {
      domToEditorInput(node.children, processText, processLineStartText).forEach((child) => {
        children.push(child);
      });
    } else {
      children.push({ type: BlockType.Paragraph, children: [{ text: '' }] });
    }
  });
  appendHeld();

  return children;
};

export const htmlToEditorInput = (unsafeHtml: string, markdown?: boolean): Descendant[] => {
  const sanitizedHtml = sanitizeCustomHtml(unsafeHtml);

  const processText = (partText: string) => {
    if (!markdown) return partText;
    return escapeMarkdownInlineSequences(partText);
  };

  const domNodes = parse(sanitizedHtml);
  const editorNodes = domToEditorInput(domNodes, processText, (lineStartText: string) => {
    if (!markdown) return lineStartText;
    return escapeMarkdownBlockSequences(lineStartText, processText);
  });
  return editorNodes;
};

export const plainToEditorInput = (text: string, markdown?: boolean): Descendant[] => {
  const editorNodes: Descendant[] = text.split('\n').map((lineText) => {
    const paragraphNode: ParagraphElement = {
      type: BlockType.Paragraph,
      children: [
        {
          text: markdown
            ? escapeMarkdownBlockSequences(lineText, escapeMarkdownInlineSequences)
            : lineText,
        },
      ],
    };
    return paragraphNode;
  });
  return editorNodes;
};
