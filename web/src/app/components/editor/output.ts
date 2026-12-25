import { Descendant, Editor } from 'slate';
import { findAndReplace } from '../../utils/findAndReplace';
import { isUserId } from '../../utils/matrix';
import { sanitizeForRegex } from '../../utils/regex';
import { sanitizeText } from '../../utils/sanitize';
import {
  parseBlockMD,
  parseInlineMD,
  plainInlineMD,
  unescapeMarkdownBlockSequences,
  unescapeMarkdownInlineSequences,
} from '../../plugins/markdown';
import type { CustomElement, FormattedText } from './slate';
import { BlockType, MarkType } from './types';

/** What the document may become; what is left out is off. */
export type OutputOptions = {
  allowTextFormatting?: boolean;
  allowInlineMarkdown?: boolean;
  allowBlockMarkdown?: boolean;
};

/** The tag of each format, from the innermost to the outermost. */
const TAGS: [MarkType, string][] = [
  [MarkType.Bold, 'strong'],
  [MarkType.Italic, 'i'],
  [MarkType.Underline, 'u'],
  [MarkType.StrikeThrough, 's'],
  [MarkType.Code, 'code'],
  [MarkType.Spoiler, 'span'],
];

/** The address of a picture: a server, which may be an IPv6 address, its port, and a media ID. */
const PICTURE = /^mxc:\/\/(?:[A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?\/[\w-]+$/;

const hasFormat = (leaf: FormattedText): boolean => TAGS.some(([mark]) => leaf[mark]);

/** Half of a character in two parts cannot stand in an address. */
const encoded = (text: string): string => encodeURI(text.replace(/\p{Surrogate}/gu, '\uFFFD'));

const spoilerTag = (reason: string | undefined): string =>
  reason ? `<span data-mx-spoiler="${sanitizeText(reason)}">` : '<span data-mx-spoiler>';

const wordsToHtml = (leaf: FormattedText, opts: OutputOptions): string => {
  if (!leaf.text) return '';
  if (!opts.allowTextFormatting || !hasFormat(leaf)) return sanitizeText(leaf.text);
  // Markdown is not read here, so nothing has to be kept from it.
  const keepsSigns = opts.allowInlineMarkdown && !leaf.code;
  const words = keepsSigns ? unescapeMarkdownInlineSequences(leaf.text) : leaf.text;
  return TAGS.reduce((html, [mark, tag]) => {
    if (!leaf[mark]) return html;
    const begin = mark === MarkType.Spoiler ? spoilerTag(leaf.spoilerReason) : `<${tag}>`;
    return `${begin}${html}</${tag}>`;
  }, sanitizeText(words));
};

type Piece = Extract<
  CustomElement,
  { type: BlockType.Mention | BlockType.Emoticon | BlockType.Command }
>;

// A kept draft may be from a time when a piece could lack a field.
const pieceToHtml = (piece: Piece): string => {
  if (piece.type === BlockType.Command) return `/${sanitizeText(piece.command ?? '')}`;
  if (piece.type === BlockType.Emoticon) {
    const { key = '', shortcode = '' } = piece;
    if (!PICTURE.test(key)) return sanitizeText(key);
    const name = sanitizeText(shortcode);
    return `<img data-mx-emoticon src="${key}" alt="${name}" title="${name}" height="32" />`;
  }
  const { id = '', name, eventId, viaServers } = piece;
  const event = eventId ? `/${encoded(eventId)}` : '';
  const via = (viaServers ?? []).map((server) => `via=${encoded(server)}`).join('&');
  const address = `https://matrix.to/#/${encoded(id)}${event}${via && `?${via}`}`;
  return `<a href="${address}">${sanitizeText(name ?? id)}</a>`;
};

const pieceToPlainText = (piece: Piece): string => {
  if (piece.type === BlockType.Command) return `/${piece.command ?? ''}`;
  if (piece.type === BlockType.Mention) return piece.id ?? '';
  const { key = '', shortcode = '' } = piece;
  return key.startsWith('mxc://') ? `:${shortcode}:` : key;
};

const isPiece = (node: Descendant): node is Piece =>
  'type' in node &&
  (node.type === BlockType.Mention ||
    node.type === BlockType.Emoticon ||
    node.type === BlockType.Command);

/**
 * The HTML of a line whose words may still be read as Markdown: `read` gets
 * them, and what a format or a piece has already made is left as it is. All
 * that a person wrote is escaped, so that every tag in it is one of ours.
 */
const readAroundTags = (html: string, read: (words: string) => string): string => {
  let depth = 0;
  return findAndReplace(
    html,
    /<(\/?)[a-z]+[^>]*?(\/?)>/g,
    ([tag, ends, alone]) => {
      if (ends) depth -= 1;
      else if (!alone) depth += 1;
      return tag;
    },
    (words) => (depth > 0 ? words : read(words))
  ).join('');
};

/** What stands within a line. */
const lineToHtml = (nodes: Descendant[], opts: OutputOptions, isMarkdownRead: boolean): string =>
  nodes
    .map((node) => {
      if (isPiece(node)) return pieceToHtml(node);
      if ('type' in node) return lineToHtml(node.children ?? [], opts, isMarkdownRead);
      const html = wordsToHtml(node, opts);
      const isPlain = !opts.allowTextFormatting || !hasFormat(node);
      return isMarkdownRead && isPlain ? parseInlineMD(html) : html;
    })
    .join('');

/** Code is what was written, whatever stands in it. */
const codeText = (nodes: Descendant[]): string =>
  nodes.map((node) => ('type' in node ? codeText(node.children) : node.text)).join('');

/** Paragraphs that follow each other, read as one text in Markdown. */
const paragraphsToHtml = (paragraphs: Descendant[][], opts: OutputOptions): string => {
  const lines = paragraphs.map((nodes) =>
    // The one sign that begins a block and is escaped in HTML.
    lineToHtml(nodes, opts, false).replace(/^(\\*)&gt;/, '$1>')
  );
  const readInline = (html: string) =>
    opts.allowInlineMarkdown ? readAroundTags(html, parseInlineMD) : html;
  // With an empty line at the end the last one gets its break, unless it is in a block.
  return parseBlockMD([...lines, ''].join('\n'), readInline);
};

const blockToHtml = (node: Descendant, opts: OutputOptions): string => {
  const line = (nodes: Descendant[]) => lineToHtml(nodes, opts, !!opts.allowInlineMarkdown);
  if (!('type' in node) || isPiece(node)) return line([node]);
  const children: Descendant[] = node.children ?? [];
  const within = () => children.map((one) => blockToHtml(one, opts)).join('');
  switch (node.type) {
    case BlockType.Paragraph:
    case BlockType.QuoteLine:
      return `${line(children)}<br/>`;
    case BlockType.Heading: {
      const tag = `h${[1, 2, 3].includes(node.level) ? node.level : 3}`;
      return `<${tag}>${line(children)}</${tag}>`;
    }
    case BlockType.ListItem:
      return `<li><p>${line(children)}</p></li>`;
    case BlockType.CodeLine:
      return `${sanitizeText(codeText(children))}\n`;
    case BlockType.BlockQuote:
      return `<blockquote>${within()}</blockquote>`;
    case BlockType.OrderedList:
      return `<ol>${within()}</ol>`;
    case BlockType.UnorderedList:
      return `<ul>${within()}</ul>`;
    case BlockType.CodeBlock:
      return `<pre><code>${within()}</code></pre>`;
    default:
      return line(children);
  }
};

/** The document as the HTML of a message. */
export const toMatrixCustomHTML = (
  node: Descendant | Descendant[],
  opts: OutputOptions
): string => {
  const nodes = Array.isArray(node) ? node : [node];
  const parts: string[] = [];
  let run: Descendant[][] = [];
  const endRun = () => {
    if (run.length > 0) parts.push(paragraphsToHtml(run, opts));
    run = [];
  };
  nodes.forEach((one) => {
    if (opts.allowBlockMarkdown && 'type' in one && one.type === BlockType.Paragraph) {
      run.push(one.children);
      return;
    }
    endRun();
    parts.push(blockToHtml(one, opts));
  });
  endRun();
  return parts.join('');
};

/** The document as plain text. With Markdown, a sign kept from being one stands there alone. */
export const toPlainText = (node: Descendant | Descendant[], isMarkdown: boolean): string => {
  const words = (one: Descendant): string => {
    if (isPiece(one)) return pieceToPlainText(one);
    if ('type' in one) return (one.children as Descendant[]).map(words).join('');
    if (!isMarkdown || one.code) return one.text;
    // Markdown is not read in words with a format, only their backslashes go.
    return hasFormat(one) ? unescapeMarkdownInlineSequences(one.text) : plainInlineMD(one.text);
  };
  const paragraph = ([first, ...others]: Descendant[]): string => {
    if (!first) return '';
    const isPlain = isMarkdown && !('type' in first) && !hasFormat(first);
    const start = isPlain
      ? unescapeMarkdownBlockSequences(first.text, plainInlineMD)
      : words(first);
    return `${start}${others.map(words).join('')}`;
  };
  const read = (one: Descendant): string => {
    if (!('type' in one) || isPiece(one)) return words(one);
    const children: Descendant[] = one.children ?? [];
    switch (one.type) {
      case BlockType.Paragraph:
        return `${paragraph(children)}\n`;
      case BlockType.QuoteLine:
        return `| ${children.map(words).join('')}\n`;
      case BlockType.ListItem:
        return `- ${children.map(words).join('')}\n`;
      case BlockType.CodeLine:
        return `${codeText(children)}\n`;
      case BlockType.Heading:
        return `${children.map(words).join('')}\n`;
      default:
        return `${children.map(read).join('')}\n`;
    }
  };
  return (Array.isArray(node) ? node : [node]).map(read).join('');
};

/** Whether the HTML says no more than the plain text, so that it need not be sent. */
export const customHtmlEqualsPlainText = (customHtml: string, plain: string): boolean =>
  customHtml === sanitizeText(plain).replace(/\n/g, '<br/>');

/** The HTML without its last break and the white space around it. */
export const trimCustomHtml = (customHtml: string): string =>
  customHtml.replace(/<br\/>$/, '').trim();

/** The text after a command's name, or the text as it is when that does not begin it. */
export const trimCommand = (name: string, text: string): string =>
  text.replace(new RegExp(`^\\s*/${sanitizeForRegex(name)}[^\\S\\n]*`), '');

type MentionsData = { room: boolean; users: Set<string> };

/** Whom the document mentions but oneself, and whether it mentions the whole room. */
export const collectMentions = (
  ownUserId: string | null,
  editor: Pick<Editor, 'children'>
): MentionsData => {
  const mentions: MentionsData = { room: false, users: new Set() };
  const look = (node: Descendant) => {
    if (!('type' in node) || node.type === BlockType.CodeBlock) return;
    if (node.type !== BlockType.Mention) {
      node.children?.forEach(look);
      return;
    }
    // Somebody may be named "room".
    if (isUserId(node.id ?? '')) {
      if (node.id !== ownUserId) mentions.users.add(node.id);
    } else if (node.name === '@room') mentions.room = true;
  };
  editor.children.forEach(look);
  return mentions;
};
