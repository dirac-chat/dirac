import React, { ReactNode } from 'react';
import { Scroll, Text } from 'folds';
import type { RenderElementProps, RenderLeafProps, RenderPlaceholderProps } from 'slate-react';
import * as css from '../../styles/CustomHtml.css';
import * as editorCss from './Editor.css';
import { Command, Emoticon, Mention } from './PieceNodes';
import type { HeadingElement } from './slate';
import { BlockType, MarkType } from './types';

/** The levels start at the second: the first heading of a page is its own. */
const HEADINGS = {
  1: { as: 'h2', size: 'H2' },
  2: { as: 'h3', size: 'H3' },
  3: { as: 'h4', size: 'H4' },
} as const;
const headingOf = ({ level }: Partial<HeadingElement>) => HEADINGS[level ?? 1] ?? HEADINGS[3];

/**
 * A line of a quote or a list. Its direction is that of the whole block, as in
 * a sent message: else its dot or the line beside it is on the other side.
 */
const withoutDirection = (attributes: RenderElementProps['attributes']) => ({
  ...attributes,
  dir: undefined,
});

export function renderElement({ attributes, element, children }: RenderElementProps) {
  switch (element.type) {
    case BlockType.Heading:
      return (
        <Text {...attributes} {...headingOf(element)} className={css.Heading}>
          {children}
        </Text>
      );
    case BlockType.BlockQuote:
      return (
        <Text {...attributes} as="blockquote" dir="auto" className={css.BlockQuote}>
          {children}
        </Text>
      );
    case BlockType.CodeBlock:
      return (
        <Text {...attributes} as="pre" className={css.CodeBlock}>
          <Scroll
            direction="Horizontal"
            variant="SurfaceVariant"
            size="300"
            visibility="Hover"
            hideTrack
          >
            <div className={css.CodeBlockInternal}>{children}</div>
          </Scroll>
        </Text>
      );
    case BlockType.OrderedList:
    case BlockType.UnorderedList:
      return (
        <Text
          {...attributes}
          as={element.type === BlockType.OrderedList ? 'ol' : 'ul'}
          dir="auto"
          className={css.List}
        >
          {children}
        </Text>
      );
    case BlockType.QuoteLine:
      return <div {...withoutDirection(attributes)}>{children}</div>;
    case BlockType.ListItem:
      return <li {...withoutDirection(attributes)}>{children}</li>;
    case BlockType.CodeLine:
      return <div {...attributes}>{children}</div>;
    case BlockType.Mention:
      return <Mention {...{ attributes, element }}>{children}</Mention>;
    case BlockType.Emoticon:
      return <Emoticon {...{ attributes, element }}>{children}</Emoticon>;
    case BlockType.Command:
      return <Command {...{ attributes, element }}>{children}</Command>;
    case BlockType.Paragraph:
      return (
        <Text {...attributes} className={css.Paragraph}>
          {children}
        </Text>
      );
    default:
      // Something another app's editor left in an old draft: its words are shown.
      return (
        <Text {...(attributes as RenderElementProps['attributes'])} as="div">
          {children}
        </Text>
      );
  }
}

/** How each format is shown, from the innermost to the outermost. */
const FORMATS: [MarkType, 'strong' | 'i' | 'u' | 's' | 'code' | 'span', string?][] = [
  [MarkType.Bold, 'strong'],
  [MarkType.Italic, 'i'],
  [MarkType.Underline, 'u'],
  [MarkType.StrikeThrough, 's'],
  [MarkType.Code, 'code', css.Code],
  // What is to be hidden is read while it is written.
  [MarkType.Spoiler, 'span', css.Spoiler()],
];

export function renderLeaf({ attributes, leaf, children }: RenderLeafProps) {
  const formatted = FORMATS.reduce<ReactNode>(
    (within, [format, Tag, className]) =>
      leaf[format] ? (
        <Tag className={className}>
          <span className={css.InlineChromiumBugfix} contentEditable={false}>
            {'\u00a0'}
          </span>
          {within}
        </Tag>
      ) : (
        within
      ),
    children
  );
  return <span {...attributes}>{formatted}</span>;
}

export function renderPlaceholder({ attributes, children }: RenderPlaceholderProps) {
  // Slate makes it as wide as the box: here it is as wide as the text.
  const style = { ...attributes.style, width: undefined, maxWidth: undefined };
  return (
    <Text as="span" {...attributes} style={style} className={editorCss.Placeholder}>
      {children}
    </Text>
  );
}
