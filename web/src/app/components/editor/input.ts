import { ChildNode, Element, isTag, isText } from 'domhandler';
import { htmlToDOM } from 'html-react-parser';
import { Descendant } from 'slate';
import {
  escapeMarkdownBlockSequences,
  escapeMarkdownInlineSequences,
} from '../../plugins/markdown';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from '../../plugins/matrix-to';
import { tryDecodeURIComponent } from '../../utils/dom';
import { sanitizeCustomHtml } from '../../utils/sanitize';
import type { CustomElement, FormattedText, HeadingLevel } from './slate';
import { BlockType, MarkType } from './types';
import { toMatrixCustomHTML, trimCustomHtml } from './output';
import { createEmoticonElement, createMentionElement } from './utils';

type Formats = Omit<FormattedText, 'text'>;
/** Words of a line; `typed` when they are signs of Markdown, which stay signs. */
type Words = { text: string; formats: Formats; typed?: boolean };
type Piece = Extract<CustomElement, { type: BlockType.Mention | BlockType.Emoticon }>;
type Line = (Words | Piece)[];

/** What stands on lines of its own: a line ends where one of these begins or ends. */
const ON_ITS_OWN = new Set(
  (
    'p div ul ol li blockquote h1 h2 h3 h4 h5 h6 pre hr table caption thead tbody tr details ' +
    'summary'
  ).split(' ')
);

const FORMATS = new Map<string, MarkType>([
  ['b', MarkType.Bold],
  ['strong', MarkType.Bold],
  ['i', MarkType.Italic],
  ['em', MarkType.Italic],
  ['u', MarkType.Underline],
  ['s', MarkType.StrikeThrough],
  ['del', MarkType.StrikeThrough],
  ['strike', MarkType.StrikeThrough],
]);

/** The signs each format can be typed with. A stranger's message may name any others. */
const SIGNS: Record<MarkType, RegExp> = {
  [MarkType.Bold]: /^\*\*$/,
  [MarkType.Italic]: /^[*_]$/,
  [MarkType.Underline]: /^__$/,
  [MarkType.StrikeThrough]: /^~~$/,
  [MarkType.Spoiler]: /^\|\|$/,
  [MarkType.Code]: /^`+$/,
};

const isPlain = (formats: Formats): boolean => Object.keys(formats).length === 0;
const isSame = (one: Formats, other: Formats): boolean => {
  const names = Object.keys(one) as (keyof Formats)[];
  return (
    names.length === Object.keys(other).length && names.every((name) => one[name] === other[name])
  );
};

const plain = (text: string): Words => ({ text, formats: {} });
const typedSign = (text: string): Words => ({ text, formats: {}, typed: true });

/** The words in these nodes as they stand in the source, with a line for each `<br>`. */
const textOf = (nodes: ChildNode[]): string =>
  nodes
    .map((node) => {
      if (isText(node)) return node.data;
      if (!isTag(node)) return '';
      return node.name === 'br' ? '\n' : textOf(node.children);
    })
    .join('');

const textInLine = (nodes: ChildNode[]): string => textOf(nodes).replace(/\s*\n\s*/g, ' ');

/** The lines of code, of which the last one may have an end of its own. */
const codeLines = (pre: Element): string[] => {
  const lines = textOf(pre.children).split(/\r?\n/);
  if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
  return lines;
};

const isEmpty = (line: Line): boolean => line.every((part) => 'text' in part && !part.text);

const isBlank = (line: Line): boolean =>
  line.every((part) => 'text' in part && isPlain(part.formats) && /^[ \t\r\n\f]*$/.test(part.text));

/** Puts lines together from what is read, as a page shows them. */
class LineReader {
  private done: Line[] = [];

  private line: Line | undefined;

  /** How often there was a line, or a block that took all lines before it. */
  private made = 0;

  /** A line break of the source, or the edge of a cell: a space, if more follows in the line. */
  private gap = false;

  private add(line: Line) {
    this.done.push(line);
    this.made += 1;
  }

  private endsInSpace(): boolean {
    const last = this.line?.[this.line.length - 1];
    return !!last && 'text' in last && last.text.endsWith(' ');
  }

  words(source: string, formats: Formats, typed = false) {
    const text = typed ? source : source.replace(/[ \t\r\f]*\n[ \t\r\n\f]*/g, '\n');
    const begins = !typed && text.startsWith('\n');
    const ends = !typed && text.endsWith('\n');
    if (begins) this.gap = true;
    const within = text.slice(begins ? 1 : 0, ends ? -1 : undefined);
    if (!within) return;
    const space = this.gap && this.line && !this.endsInSpace() ? ' ' : '';
    const shown = typed ? within : within.replace(/\n/g, ' ');
    this.line ??= [];
    if (space && typed) this.line.push(plain(space));
    this.line.push({ text: typed ? shown : `${space}${shown}`, formats, typed });
    this.gap = ends;
  }

  piece(piece: Piece) {
    if (this.gap && this.line && !this.endsInSpace()) this.line.push(plain(' '));
    this.gap = false;
    this.line ??= [];
    this.line.push(piece);
  }

  cell() {
    this.gap = true;
  }

  /** `<br>`: the line ends here, also one with nothing in it. */
  break() {
    this.add([...(this.line ?? []), plain('')]);
    this.line = undefined;
    this.gap = false;
  }

  /** The edge of a block: blanks of the source beside it are no line. */
  edge() {
    if (this.line && !isBlank(this.line)) this.add(this.line);
    this.line = undefined;
    this.gap = false;
  }

  /** Reads what is in a paragraph: there is a line, also when there is nothing in it. */
  paragraph(read: () => void) {
    this.edge();
    const before = this.made;
    read();
    if (this.made === before) this.add(this.line ?? []);
    else this.edge();
    this.line = undefined;
    this.gap = false;
  }

  /** A line that is known whole. */
  whole(line: Line) {
    this.edge();
    this.add(line);
  }

  /** All lines so far, which begins anew. */
  take(): Line[] {
    this.edge();
    const lines = this.done;
    this.made += 1;
    this.done = [];
    return lines;
  }
}

/** Parentheses the Markdown of a link can hold: in pairs, and no more than two in each other. */
const inBrackets = (address: string): string => {
  let depth = 0;
  const isPaired = Array.from(address).every((sign) => {
    if (sign === '(') depth += 1;
    if (sign === ')') depth -= 1;
    return depth >= 0 && depth <= 2;
  });
  const whole = address.trim().replace(/\s/g, '%20');
  return isPaired && depth === 0 ? whole : whole.replace(/\(/g, '%28').replace(/\)/g, '%29');
};

/** The person, room or message a link names. */
const mentionOf = (href: string, words: string): Piece | undefined => {
  // As it is written: a name with a space after it is another one.
  const name = words.trim() && words;
  const address = tryDecodeURIComponent(href);
  if (!testMatrixTo(address)) return undefined;
  const userId = parseMatrixToUser(address);
  if (userId) return createMentionElement(userId, name || userId, false);
  const event = parseMatrixToRoomEvent(address);
  const room = event ?? parseMatrixToRoom(address);
  if (!room) return undefined;
  const { roomIdOrAlias: id, viaServers } = room;
  return createMentionElement(id, name || id, false, event?.eventId, viaServers);
};

const hasContent = (nodes: ChildNode[]): boolean =>
  nodes.some((node) =>
    isText(node)
      ? node.data.trim() !== ''
      : isTag(node) && (node.name === 'img' || hasContent(node.children))
  );

/**
 * Reads nodes line by line. `takesBlock` may keep a block for itself;
 * otherwise only its lines are left of it.
 */
const readInto = (
  lines: LineReader,
  nodes: ChildNode[],
  formats: Formats,
  takesBlock?: (block: Element) => boolean
): void => {
  const read = (children: ChildNode[], within: Formats) =>
    readInto(lines, children, within, takesBlock);

  const readFormat = (element: Element, mark: MarkType, format: Formats) => {
    const sign = element.attribs['data-md'] ?? '';
    // Within other formats Markdown is not read again.
    const isTyped = isPlain(formats) && SIGNS[mark].test(sign);
    if (!isTyped) {
      read(element.children, { ...formats, ...format });
      return;
    }
    lines.words(sign, {}, true);
    if (mark === MarkType.Code) lines.words(textInLine(element.children), {}, true);
    else read(element.children, formats);
    lines.words(sign, {}, true);
  };

  const readLink = ({ attribs, children }: Element) => {
    const { href } = attribs;
    if (!href) {
      read(children, formats);
      return;
    }
    // One that was typed stays a link, also to a person or a room.
    const isTyped = attribs['data-md'] !== undefined;
    const words = textInLine(children);
    const mention = isTyped ? undefined : mentionOf(href, words);
    if (mention) {
      lines.piece(mention);
    } else if (hasContent(children) || (isTyped && words)) {
      // Markdown has no links to other kinds of addresses: such a one is words.
      const isRead = /^https?:\/\//.test(href);
      lines.words('[', formats, true);
      read(children, formats);
      lines.words('](', formats, true);
      lines.words(inBrackets(href), formats, isRead);
      lines.words(')', formats, true);
    } else lines.words(href, formats);
  };

  nodes.forEach((node) => {
    if (isText(node)) {
      lines.words(node.data, formats);
      return;
    }
    if (!isTag(node)) return;
    const { name, attribs, children } = node;
    const mark = FORMATS.get(name);
    if (name === 'br') lines.break();
    else if (ON_ITS_OWN.has(name)) {
      lines.edge();
      if (takesBlock?.(node)) return;
      if (name === 'p') lines.paragraph(() => read(children, formats));
      else if (name === 'pre')
        codeLines(node).forEach((line) => lines.whole([{ text: line, formats }]));
      else read(children, formats);
      lines.edge();
    } else if (name === 'code') readFormat(node, MarkType.Code, { code: true });
    else if (mark) readFormat(node, mark, { [mark]: true });
    else if (name === 'span' && attribs['data-mx-spoiler'] !== undefined) {
      const reason = attribs['data-mx-spoiler'];
      readFormat(node, MarkType.Spoiler, {
        spoiler: true,
        ...(reason && { spoilerReason: reason }),
      });
    } else if (formats.code) {
      // Code holds words only.
      read(children, formats);
    } else if (name === 'a') readLink(node);
    else if (name === 'img') {
      const { src, alt } = attribs;
      if (src && attribs['data-mx-emoticon'] !== undefined) {
        lines.piece(createEmoticonElement(src, alt || 'Unknown Emoji'));
      }
    } else {
      if (name === 'td' || name === 'th') lines.cell();
      read(children, formats);
    }
  });
};

/** The lines of a block, of which there is always one. */
const linesOf = (block: Element): Line[] => {
  const lines = new LineReader();
  const read = () => readInto(lines, block.children, {});
  // The blanks of a title are written ones, as in a paragraph.
  if (/^h[1-6]$/.test(block.name)) lines.paragraph(read);
  else read();
  const all = lines.take();
  return all.length > 0 ? all : [[]];
};

const oneLine = (lines: Line[]): Line =>
  lines.flatMap((line, index) => (index > 0 ? [plain(' '), ...line] : line));

/** The lines of a list, item by item. */
const itemsOf = (list: Element): Line[] => {
  const items = list.children.flatMap((child) => {
    if (isTag(child) && child.name === 'li') return linesOf(child);
    // What stands in a list outside of its items.
    const lines = new LineReader();
    readInto(lines, [child], {});
    return lines.take();
  });
  return items.length > 0 ? items : [[]];
};

/** What stands before the items of a list that was typed, from its first sign on. */
const markersFrom = (sign: string): ((index: number) => string) | undefined => {
  if (/^[-*]?$/.test(sign)) return () => sign || '-';
  if (/^\d{1,3}$/.test(sign)) {
    // The first as it was typed, and none so long that it is a year.
    return (index) => `${index === 0 ? sign : Math.min(Number(sign) + index, 999)}.`;
  }
  // A number in Roman letters, of which the first is enough.
  if (/^i$/i.test(sign)) return () => `${sign}.`;
  if (!/^[a-z]$/i.test(sign)) return undefined;
  const last = sign < 'a' ? 'Z' : 'z';
  return (index) =>
    `${String.fromCharCode(Math.min(sign.charCodeAt(0) + index, last.charCodeAt(0)))}.`;
};

/** The word after the backticks: a file, or else a language. */
const wordOfCode = (pre: Element): string => {
  const code = pre.children.find(
    (child): child is Element => isTag(child) && child.name === 'code'
  );
  const { 'data-label': label, class: names = '' } = code?.attribs ?? {};
  const word = label ?? /(?:^|\s)language-(\S+)/.exec(names)?.[1] ?? '';
  return /^[^\s`]*$/.test(word) ? word : '';
};

/** The lines a block was typed as; undefined for one that was not typed. */
const typedLines = (block: Element): Line[] | undefined => {
  const sign = block.attribs['data-md'];
  if (sign === undefined) return undefined;
  const after = (start: string, line: Line): Line => [typedSign(`${start} `), ...line];
  switch (block.name) {
    case 'blockquote':
      return sign === '>' ? linesOf(block).map((line) => after(sign, line)) : undefined;
    case 'ul':
    case 'ol': {
      const markerOf = markersFrom(sign);
      // An item with nothing in it is one from the second space on.
      return (
        markerOf &&
        itemsOf(block).map((line, index) =>
          after(markerOf(index), isEmpty(line) ? [typedSign(' ')] : line)
        )
      );
    }
    case 'pre': {
      if (!/^`{3,}$/.test(sign)) return undefined;
      const lines = codeLines(block);
      // One of them would end it when it is read again.
      if (lines.some((line) => /^``` *$/.test(line))) return undefined;
      return [`${sign}${wordOfCode(block)}`, ...lines, sign].map((line) => [typedSign(line)]);
    }
    default:
      return /^#{1,6}$/.test(sign) ? [after(sign, oneLine(linesOf(block)))] : undefined;
  }
};

/** The words that a line begins with, up to the first sign, format or piece. */
const startOf = (line: Line): { start: string; others: Line } => {
  const isStart = (part: Words | Piece): part is Words =>
    'text' in part && !part.typed && isPlain(part.formats);
  const end = line.findIndex((part) => !isStart(part));
  const words = (end === -1 ? line : line.slice(0, end)).filter(isStart);
  return {
    start: words.map(({ text }) => text).join(''),
    others: end === -1 ? [] : line.slice(end),
  };
};

/** The line with a backslash before it where it would be read as the start of a block. */
const keptFromBlocks = (line: Line): Line => {
  const { start, others } = startOf(line);
  let after = start;
  const begun = escapeMarkdownBlockSequences(start, (rest) => {
    after = rest;
    return '';
  });
  // The signs that begin a block need no backslash of their own.
  return begun ? [typedSign(begun), plain(after), ...others] : line;
};

/** Puts the backslashes into the words of a line. */
type Escape = (text: string) => string;
const asIs: Escape = (text) => text;

/**
 * The nodes of a line whose words get backslashes where they would be read as
 * Markdown. Words of the same formats become one text, as in the editor: what
 * is an address, which gets none, may go on from one to the next.
 */
const toMarkdownNodes = (line: Line, escape: Escape): Descendant[] => {
  const nodes: Descendant[] = [];
  let last: { leaf: FormattedText; formats: Formats } | undefined;
  /** The word that the next ones go on with. */
  let word = '';
  line.forEach((part) => {
    if (!('text' in part)) {
      nodes.push(part);
      last = undefined;
      return;
    }
    const { text, formats, typed } = part;
    if (!last || !isSame(last.formats, formats)) {
      const leaf = { ...formats, text: '' };
      nodes.push(leaf);
      last = { leaf, formats };
      word = '';
    }
    const written = word + text;
    last.leaf.text += typed || formats.code ? text : escape(written).slice(escape(word).length);
    // A sign that is read ends the address it stands behind.
    word = typed ? '' : written.split(/\s/).pop() ?? '';
  });
  return nodes;
};

/** The nodes of a line; without `escape` Markdown is off. */
const toNodes = (line: Line, escape?: Escape, isParagraph = false): Descendant[] => {
  if (line.length === 0) return [{ text: '' }];
  if (escape) return toMarkdownNodes(isParagraph ? keptFromBlocks(line) : line, escape);
  return line.map((part) => ('text' in part ? { ...part.formats, text: part.text } : part));
};

const BLOCKS: Record<string, [BlockType, BlockType]> = {
  blockquote: [BlockType.BlockQuote, BlockType.QuoteLine],
  ol: [BlockType.OrderedList, BlockType.ListItem],
  ul: [BlockType.UnorderedList, BlockType.ListItem],
  pre: [BlockType.CodeBlock, BlockType.CodeLine],
};

const documentOf = (nodes: ChildNode[], escape?: Escape): Descendant[] => {
  const document: Descendant[] = [];
  const lines = new LineReader();
  const addParagraphs = (all: Line[]) =>
    all.forEach((line) =>
      document.push({
        type: BlockType.Paragraph,
        children: toNodes(line, escape, true),
      } as Descendant)
    );

  const linesIn = (block: Element): Line[] => {
    if (block.name === 'pre') return codeLines(block).map((line) => [typedSign(line)]);
    return block.name === 'blockquote' ? linesOf(block) : itemsOf(block);
  };

  const takeBlock = (block: Element): boolean => {
    const [, level] = /^h([1-6])$/.exec(block.name) ?? [];
    const kind = BLOCKS[block.name];
    if (!level && !kind) return false;
    addParagraphs(lines.take());
    const typed = typedLines(block);
    if (typed) {
      addParagraphs(typed);
    } else if (level) {
      document.push({
        type: BlockType.Heading,
        level: Math.min(Number(level), 3) as HeadingLevel,
        children: toNodes(oneLine(linesOf(block)), escape),
      } as Descendant);
    } else {
      const [type, child] = kind;
      const children = linesIn(block).map((line) => ({
        type: child,
        children: toNodes(line, escape),
      }));
      document.push({ type, children } as Descendant);
    }
    return true;
  };

  readInto(lines, nodes, {}, takeBlock);
  // What is sent has no break after its last line, so one there is followed by an empty line.
  const last = nodes.filter((node) => !isText(node) || node.data.trim()).pop();
  if (last && isTag(last) && last.name === 'br') lines.whole([]);
  addParagraphs(lines.take());
  return document;
};

/** The document that a message was written as, from its HTML, which may be anybody's. */
export const htmlToEditorInput = (unsafeHtml: string, markdown = false): Descendant[] => {
  const nodes = htmlToDOM(sanitizeCustomHtml(unsafeHtml)) as unknown as ChildNode[];
  if (!markdown) return documentOf(nodes);
  const document = documentOf(nodes, escapeMarkdownInlineSequences);
  if (!unsafeHtml.includes('data-md')) return document;
  const isSentSame = (one: Descendant[]) =>
    trimCustomHtml(
      toMatrixCustomHTML(one, {
        allowTextFormatting: true,
        allowBlockMarkdown: true,
        allowInlineMarkdown: true,
      })
    ) === unsafeHtml;
  if (isSentSame(document)) return document;
  // A sign without a pair can decide what the next ones are, as in
  // "*note: **this**". There it is only the same without its backslash.
  const written = documentOf(nodes, asIs);
  return isSentSame(written) ? written : document;
};

/** A plain text as a document: a paragraph for each of its lines. */
export const plainToEditorInput = (text: string, markdown = false): Descendant[] =>
  text.split('\n').map((line) => ({
    type: BlockType.Paragraph,
    children: [
      {
        text: markdown ? escapeMarkdownBlockSequences(line, escapeMarkdownInlineSequences) : line,
      },
    ],
  }));
