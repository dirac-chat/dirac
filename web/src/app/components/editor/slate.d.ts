// The shape of a message being written, as it is also stored in drafts.

import type { BaseEditor } from 'slate';
import type { HistoryEditor } from 'slate-history';
import type { ReactEditor } from 'slate-react';
import type { BlockType, MarkType } from './types';

export type HeadingLevel = 1 | 2 | 3;

export type Editor = BaseEditor & HistoryEditor & ReactEditor;

export type Text = { text: string };

export type FormattedText = Text & { [Format in `${MarkType}`]?: boolean } & {
  /** The reason another app gave for a spoiler: not shown here, and sent along with it. */
  spoilerReason?: string;
};

/** A piece holds one text, which is always empty. */
type Piece<Type extends BlockType> = { type: Type; children: Text[] };

export type MentionElement = Piece<BlockType.Mention> & {
  /** A person's ID, or a room's ID or address. */
  id: string;
  name: string;
  /** It means the user, or the room they are in. */
  highlight: boolean;
  eventId?: string;
  viaServers?: string[];
};
export type EmoticonElement = Piece<BlockType.Emoticon> & {
  /** The character itself, or the `mxc://` address of a picture. */
  key: string;
  shortcode: string;
};
export type CommandElement = Piece<BlockType.Command> & {
  /** The name without its slash. */
  command: string;
};
export type PieceElement = MentionElement | EmoticonElement | CommandElement;
/** What stands within a line. */
export type InlineElement = Text | FormattedText | PieceElement;

type Line<Type extends BlockType> = { type: Type; children: InlineElement[] };

export type ParagraphElement = Line<BlockType.Paragraph>;
export type HeadingElement = Line<BlockType.Heading> & { level: HeadingLevel };
export type QuoteLineElement = Line<BlockType.QuoteLine>;
export type ListItemElement = Line<BlockType.ListItem>;
export type CodeLineElement = { type: BlockType.CodeLine; children: Text[] };

export type BlockQuoteElement = { type: BlockType.BlockQuote; children: QuoteLineElement[] };
export type CodeBlockElement = { type: BlockType.CodeBlock; children: CodeLineElement[] };
export type OrderedListElement = { type: BlockType.OrderedList; children: ListItemElement[] };
export type UnorderedListElement = { type: BlockType.UnorderedList; children: ListItemElement[] };

export type CustomElement =
  | PieceElement
  | ParagraphElement
  | HeadingElement
  | QuoteLineElement
  | ListItemElement
  | CodeLineElement
  | BlockQuoteElement
  | CodeBlockElement
  | OrderedListElement
  | UnorderedListElement;

declare module 'slate' {
  interface CustomTypes {
    Editor: Editor;
    Element: CustomElement;
    Text: FormattedText;
  }
}
