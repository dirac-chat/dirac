// The names of what stands in a message being written. Drafts are stored with
// these strings, so none of them may ever change.

/** The formats words can have, each a field of the text that has it. */
export enum MarkType {
  Bold = 'bold',
  Italic = 'italic',
  Underline = 'underline',
  StrikeThrough = 'strikeThrough',
  Code = 'code',
  Spoiler = 'spoiler',
}

/** The kinds of nodes: lines, the blocks around lines, and the pieces within them. */
export enum BlockType {
  // Lines that stand by themselves
  Paragraph = 'paragraph',
  Heading = 'heading',

  // Blocks, each with its own kind of line
  CodeBlock = 'code-block',
  CodeLine = 'code-line',
  BlockQuote = 'block-quote',
  QuoteLine = 'quote-line',
  OrderedList = 'ordered-list',
  UnorderedList = 'unordered-list',
  ListItem = 'list-item',

  // Pieces: one unit each, without words of their own
  Mention = 'mention',
  Emoticon = 'emoticon',
  Command = 'command',
}
