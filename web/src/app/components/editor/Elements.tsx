import { Scroll, Text } from 'folds';
import React, { useEffect, useRef } from 'react';
import { Editor, Transforms } from 'slate';
import {
  ReactEditor,
  RenderElementProps,
  RenderLeafProps,
  useFocused,
  useSelected,
  useSlate,
  useSlateStatic,
} from 'slate-react';
import { PackMedia } from '../PackMedia';

import * as css from '../../styles/CustomHtml.css';
import { CommandElement, EmoticonElement, LinkElement, MentionElement } from './slate';
import { getBeginCommand } from './utils';
import { BlockType } from './types';

// Put this at the start and end of an inline component to work around this Chromium bug:
// https://bugs.chromium.org/p/chromium/issues/detail?id=1249405
function InlineChromiumBugfix() {
  return (
    <span className={css.InlineChromiumBugfix} contentEditable={false}>
      {String.fromCodePoint(160) /* Non-breaking space */}
    </span>
  );
}

function useInlineVoidCaret(element: MentionElement | EmoticonElement) {
  const editor = useSlateStatic();

  // Tapping an inline void lets Android detach the IME and dismiss the soft
  // keyboard (collapsing the composer / emoji board) and selects the void (the
  // "white border"). The fix is to preventDefault the *touchstart*: that's the
  // event the detach hangs off. It MUST be a native listener with
  // `{ passive: false }` — React registers touchstart as passive, so a React
  // onTouchStart/onPointerDown can't cancel it. We then focus the editor and put
  // the caret after the inline void, so tapping a mention or emoji places a text caret.
  const visualRef = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = visualRef.current;
    if (!el) return undefined;
    const handler = (event: Event) => {
      // Secondary clicks must preserve the selection used by Copy/Cut.
      if (event instanceof PointerEvent && event.button !== 0) return;
      event.preventDefault();
      try {
        const path = ReactEditor.findPath(editor, element);
        ReactEditor.focus(editor);
        const point = Editor.after(editor, path);
        if (point) Transforms.select(editor, point);
      } catch {
        ReactEditor.focus(editor);
      }
    };
    el.addEventListener('touchstart', handler, { passive: false });
    el.addEventListener('pointerdown', handler);
    return () => {
      el.removeEventListener('touchstart', handler);
      el.removeEventListener('pointerdown', handler);
    };
  }, [editor, element]);

  return visualRef;
}

function RenderMentionElement({
  attributes,
  element,
  children,
}: { element: MentionElement } & RenderElementProps) {
  const selected = useSelected();
  const focused = useFocused();
  const visualRef = useInlineVoidCaret(element);

  // Slate supplies contentEditable=false in attributes for inline voids. Remove
  // it from the wrapper so the spacer inherits editability from the composer.
  return (
    <span {...attributes} contentEditable={undefined}>
      {children}
      <span
        ref={visualRef}
        className={css.Mention({
          highlight: element.highlight,
          focus: selected && focused,
        })}
        contentEditable={false}
      >
        {element.name}
      </span>
    </span>
  );
}
function RenderCommandElement({
  attributes,
  element,
  children,
}: { element: CommandElement } & RenderElementProps) {
  const selected = useSelected();
  const focused = useFocused();
  const editor = useSlate();

  return (
    <span
      {...attributes}
      className={css.Command({
        focus: selected && focused,
        active: getBeginCommand(editor) === element.command,
      })}
      contentEditable={false}
    >
      {`/${element.command}`}
      {children}
    </span>
  );
}

function RenderEmoticonElement({
  attributes,
  element,
  children,
}: { element: EmoticonElement } & RenderElementProps) {
  const selected = useSelected();
  const focused = useFocused();
  const visualRef = useInlineVoidCaret(element);

  // Slate void pattern: keep `attributes` + the spacer `{children}` on an
  // EDITABLE wrapper, and put ONLY the visual inside the contentEditable={false}
  // span. Previously `{children}` lived inside the non-editable span, so there
  // was no editable position beside the emoji — deleting an adjacent one made
  // the browser select this emoji's <img> (the "white border") instead of
  // placing a caret, which blurred the composer and closed the soft keyboard.
  return (
    <span className={css.EmoticonBase} {...attributes} contentEditable={undefined}>
      {children}
      <span
        ref={visualRef}
        className={css.Emoticon({
          focus: selected && focused,
        })}
        contentEditable={false}
      >
        {element.key.startsWith('mxc://') ? (
          <PackMedia
            className={css.EmoticonImg}
            mxc={element.key}
            size={64}
            alt={element.shortcode}
            draggable={false}
          />
        ) : (
          element.key
        )}
      </span>
    </span>
  );
}

function RenderLinkElement({
  attributes,
  element,
  children,
}: { element: LinkElement } & RenderElementProps) {
  return (
    <a href={element.href} {...attributes}>
      <InlineChromiumBugfix />
      {children}
    </a>
  );
}

export function RenderElement({ attributes, element, children }: RenderElementProps) {
  switch (element.type) {
    case BlockType.Paragraph:
      return (
        <Text {...attributes} className={css.Paragraph}>
          {children}
        </Text>
      );
    case BlockType.Heading:
      if (element.level === 1)
        return (
          <Text className={css.Heading} as="h2" size="H2" {...attributes}>
            {children}
          </Text>
        );
      if (element.level === 2)
        return (
          <Text className={css.Heading} as="h3" size="H3" {...attributes}>
            {children}
          </Text>
        );
      if (element.level === 3)
        return (
          <Text className={css.Heading} as="h4" size="H4" {...attributes}>
            {children}
          </Text>
        );
      return (
        <Text className={css.Heading} as="h3" size="H3" {...attributes}>
          {children}
        </Text>
      );
    case BlockType.CodeLine:
      return <div {...attributes}>{children}</div>;
    case BlockType.CodeBlock:
      return (
        <Text as="pre" className={css.CodeBlock} {...attributes}>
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
    case BlockType.QuoteLine:
      return <div {...attributes}>{children}</div>;
    case BlockType.BlockQuote:
      return (
        <Text as="blockquote" className={css.BlockQuote} {...attributes}>
          {children}
        </Text>
      );
    case BlockType.ListItem:
      return (
        <Text as="li" {...attributes}>
          {children}
        </Text>
      );
    case BlockType.OrderedList:
      return (
        <ol className={css.List} {...attributes}>
          {children}
        </ol>
      );
    case BlockType.UnorderedList:
      return (
        <ul className={css.List} {...attributes}>
          {children}
        </ul>
      );
    case BlockType.Mention:
      return (
        <RenderMentionElement attributes={attributes} element={element}>
          {children}
        </RenderMentionElement>
      );
    case BlockType.Emoticon:
      return (
        <RenderEmoticonElement attributes={attributes} element={element}>
          {children}
        </RenderEmoticonElement>
      );
    case BlockType.Link:
      return (
        <RenderLinkElement attributes={attributes} element={element}>
          {children}
        </RenderLinkElement>
      );
    case BlockType.Command:
      return (
        <RenderCommandElement attributes={attributes} element={element}>
          {children}
        </RenderCommandElement>
      );
    default:
      return (
        <Text className={css.Paragraph} {...attributes}>
          {children}
        </Text>
      );
  }
}

export function RenderLeaf({ attributes, leaf, children }: RenderLeafProps) {
  let child = children;
  if (leaf.bold)
    child = (
      <strong {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </strong>
    );
  if (leaf.italic)
    child = (
      <i {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </i>
    );
  if (leaf.underline)
    child = (
      <u {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </u>
    );
  if (leaf.strikeThrough)
    child = (
      <s {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </s>
    );
  if (leaf.code)
    child = (
      <code className={css.Code} {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </code>
    );
  if (leaf.spoiler)
    child = (
      <span className={css.Spoiler()} {...attributes}>
        <InlineChromiumBugfix />
        {child}
      </span>
    );

  if (child !== children) return child;

  return <span {...attributes}>{child}</span>;
}
