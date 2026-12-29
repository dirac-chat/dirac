/* eslint-disable no-use-before-define */
// Reads the text of messages, plain and formatted, into what the app shows for
// it: links, people and rooms, emoji, code, spoilers and pictures. Formatted
// text has been cleaned before (`utils/sanitize.ts`).

import React, {
  CSSProperties,
  ComponentPropsWithoutRef,
  ReactElement,
  ReactNode,
  SyntheticEvent,
  memo,
  useId,
  useMemo,
  useState,
} from 'react';
import classNames from 'classnames';
import parse, { DOMNode, HTMLReactParserOptions, domToReact } from 'html-react-parser';
import { ChildNode, Element, Text as DomText, isTag, isText } from 'domhandler';
import { IntermediateRepresentation, Opts as LinkifyOpts, OptFn } from 'linkifyjs';
import { Box, Chip, config, Header, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import * as css from '../styles/CustomHtml.css';
import { NotificationText, useMentionHighlightSuppressed } from '../components/NotificationText';
import { nameApart } from '../components/nameApart';
import { CustomEmoji } from '../components/message/CustomEmoji';
import { InlinePicture } from '../components/message/InlinePicture';
import { ClosedSpoiler, Spoiler } from '../components/message/Spoiler';
import { useTimeoutToggle } from '../hooks/useTimeoutToggle';
import { copyToClipboard, tryDecodeURIComponent } from '../utils/dom';
import { findAndReplace } from '../utils/findAndReplace';
import { onEnterOrSpace } from '../utils/keyboard';
import { inWrittenOrder, otherAddress, saysMoreThanRoom, setsDirection } from '../utils/linkWords';
import { getMxIdLocalPart } from '../utils/matrix';
import { ADDRESS_OR_EMOJI_REG_G, sanitizeForRegex } from '../utils/regex';
import { SPOILER_INSIDE, onlySpoilers, separateSpoilers } from '../utils/spoilers';
import { Ink, THEMES, Theme, namedColor, readableColor } from '../utils/textColors';
import { CodeText } from './code-colors/CodeText';
import { countLines, languageTitle } from './code-colors/colored';
import { surelyIn } from './code-colors/surely';
import { getHexcodeForEmoji, getShortcodeFor } from './emoji';
import { codeBlockAttribs, extractTextFromChildren, spoilerReason } from './htmlNodes';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from './matrix-to';

/** What the reader asks of the account and the room a message is in. */
export type MessageRenderContext = {
  /** The user who reads. */
  userId: string;
  /** A room the user knows, by its ID or its address. */
  room: (roomIdOrAlias: string) => { roomId: string; name: string } | undefined;
  /** What a person is called in the message's room. */
  memberName: (userId: string) => string | undefined;
  /** The same as an element that follows a new name, with what to show while there is none. */
  liveMemberName?: (userId: string, fallback: string) => ReactNode;
  mediaUrl: (mxc: string) => string | null | undefined;
};

/* Links */

const OUTSIDE = { target: '_blank', rel: 'noopener noreferrer' };

export const LINKIFY_OPTS: LinkifyOpts = {
  attributes: OUTSIDE,
  validate: {
    // Not what only looks like an address, such as a file's name.
    url: (value) => /^(?:https?|ftp|mailto|magnet):/.test(value),
  },
};

/**
 * Reads HTML with what these make of its texts and of its elements. What they
 * give undefined for shows as it is.
 */
const readingWith = (
  text: (node: DomText) => ReactElement | undefined,
  element: (node: Element) => ReactElement | undefined
): HTMLReactParserOptions => ({
  replace: (dom) => {
    const node = dom as ChildNode;
    if (isTag(node)) return element(node);
    return isText(node) ? text(node) : undefined;
  },
});

/* Emoji */

const emojiPiece = (emoji: string, key: number): ReactElement => (
  <span key={key} className={css.EmoticonBase}>
    <span className={css.Emoticon()} title={getShortcodeFor(getHexcodeForEmoji(emoji))}>
      {emoji}
    </span>
  </span>
);

/** The text with each of its emoji a little larger, and named under the pointer. */
export const scaleSystemEmoji = (text: string): (string | ReactElement)[] => {
  const parts: (string | ReactElement)[] = [];
  let words = '';
  const add = (more: string) => {
    words += more;
  };
  findAndReplace(
    text,
    ADDRESS_OR_EMOJI_REG_G,
    ({ 0: found, 1: emoji, index }) => {
      // An address is a part of its words: a text cut in two is not drawn as one is.
      if (!emoji) add(found);
      else {
        parts.push(words, emojiPiece(emoji, index ?? 0));
        words = '';
      }
    },
    add
  );
  parts.push(words);
  return parts;
};

/** A message with a spoiler in one line: its words and emoji, the spoilers closed. */
export const scaleSystemEmojiWithSpoilers = (formattedHtml: string): ReactNode => {
  const options = readingWith(
    ({ data }) => <>{scaleSystemEmoji(data)}</>,
    (element) => {
      const reason = spoilerReason(element);
      return reason === undefined ? undefined : (
        <ClosedSpoiler reason={reason || undefined}>
          {domToReact(element.children as DOMNode[], options)}
        </ClosedSpoiler>
      );
    }
  );
  return parse(onlySpoilers(formattedHtml), options);
};

/* Marks of a search */

/** Finds any of these words, however large their letters are; undefined for none. */
export const makeHighlightRegex = (words: string[]): RegExp | undefined => {
  const parts = words.filter(Boolean).map(sanitizeForRegex);
  return parts.length > 0 ? new RegExp(parts.join('|'), 'gi') : undefined;
};

export const highlightText = (regex: RegExp, texts: string[]): ReactNode[] =>
  texts.flatMap((text) =>
    findAndReplace<ReactNode, ReactNode>(
      text,
      regex,
      (match) => (
        <span key={`${text}-${match.index}`} className={css.highlightText}>
          {match[0]}
        </span>
      ),
      (part) => part
    )
  );

/* People, rooms and messages */

type LinkProps = ComponentPropsWithoutRef<'a'>;

/** What makes a link to a person or a room one of the app's own, given what to do when it is pressed. */
export const makeMentionCustomProps = (
  handler?: (evt: SyntheticEvent<HTMLElement>) => void
): LinkProps => ({
  ...OUTSIDE,
  role: 'link',
  tabIndex: -1,
  ...(handler && {
    tabIndex: 0,
    onClick: handler,
    onKeyDown: onEnterOrSpace(handler),
    'data-internal-mention': true,
  }),
});

/** Someone's name. The reader's own stands out, unless its sender's mentions are blocked. */
function PersonMention({
  link,
  isReader,
  children,
}: {
  link: LinkProps;
  isReader: boolean;
  children: ReactNode;
}) {
  const highlight = !useMentionHighlightSuppressed() && isReader;
  return (
    <a
      {...link}
      className={css.Mention({ highlight })}
      data-mention-highlight={highlight || undefined}
    >
      @{children}
    </a>
  );
}

type RoomLink = {
  id: string;
  /** The name of a room the reader knows. */
  name?: string;
  /** What stands before the room when the link is to a message in it. */
  message?: string;
  props: LinkProps;
};

/** Where a link to a room or to a message in it leads, as far as it is known here. */
const roomLink = (context: MessageRenderContext, href: string): RoomLink | undefined => {
  const event = parseMatrixToRoomEvent(href);
  const target = event ?? parseMatrixToRoom(href);
  if (!target) return undefined;
  const room = context.room(target.roomIdOrAlias);
  const id = room?.roomId ?? target.roomIdOrAlias;
  const data = {
    'data-mention-id': id,
    'data-mention-event-id': event?.eventId,
    'data-mention-thread-id': event?.threadRootId,
    'data-mention-via': target.viaServers?.join(','),
  };
  const message = event?.threadRootId ? 'Thread message in ' : 'Message in ';
  return { id, name: room?.name, message: event && message, props: { href, ...data } };
};

/**
 * A link to a person, a room or a message, called what they are called here;
 * undefined for any other link.
 */
export const renderMention = (
  context: MessageRenderContext,
  currentRoomId: string,
  href: string,
  customProps: LinkProps
): ReactElement | undefined => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const name = context.memberName(userId) ?? getMxIdLocalPart(userId) ?? userId;
    const link = { ...customProps, href, 'data-mention-id': userId };
    return (
      <PersonMention link={link} isReader={userId === context.userId}>
        {context.liveMemberName ? context.liveMemberName(userId, name) : nameApart(name)}
      </PersonMention>
    );
  }
  const link = roomLink(context, href);
  if (!link) return undefined;
  const { id, name, message, props } = link;
  return (
    <a {...customProps} {...props} className={css.Mention({ highlight: id === currentRoomId })}>
      {message}
      {nameApart(name === undefined ? id : `#${name}`)}
    </a>
  );
};

/** Draws the addresses found in a text, those of people and rooms by `mention`. */
export const factoryRenderLinkifyWithMention = (
  mention: (href: string) => ReactElement | undefined
): OptFn<(ir: IntermediateRepresentation) => unknown> =>
  function drawLink(link) {
    const { tagName, attributes, content } = link;
    const href = tryDecodeURIComponent(attributes.href);
    const found = tagName === 'a' && testMatrixTo(href) ? mention(href) : undefined;
    return found ?? React.createElement(tagName, attributes, content);
  };

/* Code */

/** A longer block is folded at first. */
const FOLDED_LINES = 14;

/** Whether a title says no more than what file the code is from, in letters that show. */
const isFileName = (title: string): boolean =>
  !/[\u115F\u1160\u2800\u3164\uFFA0]/.test(title) &&
  /^[^\p{C}\p{Z}]+\.[\p{L}\p{N}_+~-]+$/u.test(title);

/** The first language that the class of cleaned code names. */
const languageIn = (className: string | undefined): string | undefined =>
  /^language-(\S+)/.exec(className ?? '')?.[1];

/** What a block is called, and whether that is its sender's word for it. */
const titleOf = (
  code: string,
  language: string | undefined,
  label: string | undefined
): { title: string; bySender: boolean } => {
  if (label && isFileName(label)) return { title: label, bySender: true };
  const likely = language ?? surelyIn(code);
  const title = likely && languageTitle(likely);
  if (title) return { title, bySender: false };
  // Nobody here knows that language, but it may still be the name of one.
  if (language && language.length <= 24 && !/[^\w+#.-]/.test(language))
    return { title: language, bySender: true };
  return { title: 'Code', bySender: false };
};

/** Copies the code, and says so for a while. */
function CopyCode({ code }: { code: string }) {
  const [done, setDone] = useTimeoutToggle();
  const look = done
    ? ({ variant: 'Success', before: <Icon size="50" src={Icons.Check} /> } as const)
    : ({ variant: 'Surface' } as const);
  return (
    <Chip
      {...look}
      fill="None"
      radii="Pill"
      onClick={() => {
        copyToClipboard(code);
        setDone();
      }}
    >
      <Text size="B300">{done ? 'Copied' : 'Copy'}</Text>
    </Chip>
  );
}

type CodeBlockProps = {
  code: string;
  /** With the language that its sender names. */
  className?: string;
  /** What its sender calls it. */
  label?: string;
  highlightRegex?: RegExp;
};
const CodeBlock = memo(({ code, className, label, highlightRegex }: CodeBlockProps) => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const language = languageIn(className);
  const { title, bySender } = useMemo(
    () => titleOf(code, language, label),
    [code, language, label]
  );
  const [folds, count] = useMemo(
    // It folds for an empty last line, too, though that is not told.
    () => [countLines(code) > FOLDED_LINES, countLines(code.replace(/\n$/, ''))],
    [code]
  );
  const folded = folds && !open;

  const heading = (
    <Box grow="Yes" alignItems="Center" gap="200">
      <Text size="L400" truncate className={bySender ? css.CodeBlockFile : undefined}>
        {title}
      </Text>
      {folds && (
        <Text size="T200" priority="300" style={{ flexShrink: 0 }}>
          {`${count} lines`}
        </Text>
      )}
    </Box>
  );
  const unfold = folds && (
    <IconButton
      variant="SurfaceVariant"
      size="300"
      radii="300"
      outlined
      onClick={() => setOpen(folded)}
      aria-label={folded ? 'Show all lines' : 'Show fewer lines'}
      aria-expanded={open}
      aria-controls={id}
    >
      <Icon size="50" src={folded ? Icons.ChevronBottom : Icons.ChevronTop} />
    </IconButton>
  );
  return (
    <Text as="pre" size="T300" className={css.CodeBlock}>
      <Header size="400" className={css.CodeBlockHeader} data-copy="skip">
        {heading}
        <Box shrink="No" alignItems="Center" gap="200">
          <CopyCode code={code} />
          {unfold}
        </Box>
      </Header>
      <Scroll
        className={folded ? css.CodeBlockFolded : undefined}
        style={folds ? { paddingBottom: config.space.S400 } : undefined}
        direction="Both"
        variant="SurfaceVariant"
        size="300"
        visibility="Hover"
        hideTrack
        data-code-scroll
      >
        <div id={id} className={css.CodeBlockInternal}>
          <ErrorBoundary fallback={<code>{code}</code>}>
            <CodeText {...{ code, className, language, highlightRegex }} />
          </ErrorBoundary>
        </div>
      </Scroll>
      {folded && <div className={css.CodeBlockShadow} />}
    </Text>
  );
});
CodeBlock.displayName = 'CodeBlock';

/* Colors */

const THEME_NAMES: Theme[] = ['light', 'dark'];

/** A value for each theme, as variables of that name; none where there is no value. */
const byTheme = (name: string, valueFor: (theme: Theme) => string | undefined): CSSProperties =>
  Object.fromEntries(
    THEME_NAMES.map((theme) => [`--${name}-${theme}`, valueFor(theme)]).filter(
      ([, value]) => value !== undefined
    )
  );

/** How the text of an element shows that its sender gave a color, or a ground. */
const coloredText = (ink: Ink) => {
  const ground = ink.background;
  const style: CSSProperties = byTheme('text', (theme) => readableColor(ink, theme) ?? ink.color);
  if (!ground) return { className: css.Colored, style };
  const links = byTheme('link', (theme) => {
    const color = THEMES[theme].link;
    return readableColor({ color, background: ground }, theme) ?? color;
  });
  return {
    className: classNames(css.Colored, css.ColoredLinks),
    style: { ...style, ...links, backgroundColor: ground },
  };
};

/* Formatted text */

/** In what size custom emoji are asked for, in pixels. */
const EMOJI_SIZE = 64;

/** The size of a heading by its level, from the first on. */
const HEADING_SIZES = ['H2', 'H3', 'H4', 'H4', 'H5', 'H6'] as const;

/** Whether some element in these nodes is as asked. */
const holds = (nodes: ChildNode[], check: (element: Element) => boolean): boolean =>
  nodes.some((node) => isTag(node) && (check(node) || holds(node.children, check)));

const isPicture = ({ name, attribs }: Element): boolean =>
  name === 'img' && attribs['data-mx-emoticon'] === undefined;

type ParserOptions = {
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
  handleMentionClick?: Parameters<typeof makeMentionCustomProps>[0];
};
/** What is known of a text from the elements it is in. */
type Setting = {
  /** The colors its sender gave it, and whether a spoiler is behind it. */
  ink: Ink;
  inLink?: boolean;
};

/** How to read cleaned HTML for a room; made once for all of its messages. */
export const getHtmlParser = (
  context: MessageRenderContext,
  roomId: string,
  { linkifyOpts, highlightRegex, handleMentionClick }: ParserOptions
): HTMLReactParserOptions => {
  const mentionProps = makeMentionCustomProps(handleMentionClick);

  const readerIn = (setting: Setting): HTMLReactParserOptions => {
    const { ink, inLink } = setting;

    const childrenOf = (node: Element, within?: Partial<Setting>): ReactNode =>
      domToReact(
        node.children as DOMNode[],
        within ? readerIn({ ...setting, ...within }) : options
      );

    const readText = (node: DomText): ReactElement | undefined => {
      // Between the rows of a table no text may stand, not even a space.
      const holder = node.parent && isTag(node.parent) ? node.parent.name : '';
      if (/^t(?:able|head|body|r)$/.test(holder) && !node.data.trim()) return undefined;
      // The words of a link lead where it does, whatever they are.
      const reading = inLink
        ? { render: (part: string) => scaleSystemEmoji(inWrittenOrder(part)) }
        : { render: scaleSystemEmoji, linkifyOpts };
      return (
        <NotificationText
          {...reading}
          text={node.data}
          node={node}
          highlightRegex={highlightRegex}
        />
      );
    };

    const readLink = (node: Element): ReactElement => {
      const { href, 'data-apart': apart } = node.attribs;
      const words = extractTextFromChildren(node.children);
      const children = () => childrenOf(node, { inLink: true });
      const marks = { 'data-apart': apart };
      if (!href) return <a {...marks}>{children()}</a>;

      const decoded = tryDecodeURIComponent(href);
      if (testMatrixTo(decoded)) {
        const props = { ...mentionProps, ...marks };
        const room = roomLink(context, decoded);
        if (room && saysMoreThanRoom(words, room.name)) {
          return (
            <a {...props} {...room.props}>
              {children()}
            </a>
          );
        }
        const mention = renderMention(context, roomId, decoded, props);
        if (mention) return mention;
      }

      const other = otherAddress(words, href);
      return (
        <a href={href} {...OUTSIDE} {...marks} title={other} data-other-address={other && true}>
          {children()}
        </a>
      );
    };

    /** The look of an element with colors of its own, and the colors of what is in it. */
    const inColors = (
      { name, attribs }: Element,
      inSpoiler: boolean
    ): { inner: Ink; className?: string; style?: CSSProperties } => {
      const background = attribs['data-mx-bg-color'];
      const color =
        attribs['data-mx-color'] ??
        (name === 'font' && attribs.color ? namedColor(attribs.color) : undefined);
      const inner: Ink = {
        color: color ?? ink.color,
        background: background ?? (inSpoiler ? undefined : ink.background),
        inSpoiler: inSpoiler || ink.inSpoiler,
      };
      if (!background && !color && !(inSpoiler && inner.color)) return { inner };
      return { inner, ...coloredText(inner) };
    };

    const readSpoiler = (node: Element, reason: string): ReactElement => {
      const { inner, className, style } = inColors(node, true);
      const inside: string | undefined = node.attribs[SPOILER_INSIDE];
      let room: 'picture' | 'blocks' | undefined;
      let children: ReactNode;
      if (inside === undefined) {
        if (holds(node.children, isPicture)) room = 'picture';
        children = childrenOf(node, { ink: inner });
      } else {
        const nodes = /<(?:blockquote|details|div|h[1-6]|hr|[ou]l|p|pre|table)\b/.test(inside);
        if (nodes) room = 'blocks';
        else if (/<img(?![^>]* data-mx-emoticon)/.test(inside)) room = 'picture';
        children = parseMessageHtml(inside, readerIn({ ...setting, ink: inner }));
      }
      return (
        <Spoiler reason={reason || undefined} holds={room} className={className} style={style}>
          {children}
        </Spoiler>
      );
    };

    const readCodeBlock = (node: Element): ReactElement => {
      const attribs = codeBlockAttribs(node.children);
      return (
        <CodeBlock
          code={extractTextFromChildren(node.children)}
          className={attribs?.class}
          label={attribs?.['data-label']}
          highlightRegex={highlightRegex}
        />
      );
    };

    const readPicture = ({ attribs }: Element): ReactElement | undefined => {
      const { src, alt, title, width, height } = attribs;
      // Its description shows in place of a picture that no server has.
      if (!context.mediaUrl(src)) return undefined;
      const picture = { mxc: src, alt, title };
      return attribs['data-mx-emoticon'] !== undefined ? (
        <CustomEmoji {...picture} size={EMOJI_SIZE} />
      ) : (
        <InlinePicture key={src} {...picture} roomId={roomId} width={width} height={height} />
      );
    };

    const readElement = (node: Element): ReactElement | undefined => {
      const { name, attribs } = node;
      switch (name) {
        case 'h1':
        case 'h2':
        case 'h3':
        case 'h4':
        case 'h5':
        case 'h6': {
          const level = Number(name.slice(1));
          // The page itself has the first two levels.
          const as = `h${Math.min(level + 2, 6)}` as 'h3' | 'h4' | 'h5' | 'h6';
          return (
            <Text as={as} size={HEADING_SIZES[level - 1]} className={css.Heading}>
              {childrenOf(node)}
            </Text>
          );
        }
        case 'p':
          return <p className={css.ApartParagraph}>{childrenOf(node)}</p>;
        // The side of a line or a dot is that of the first letter.
        case 'blockquote':
          return (
            <blockquote className={css.BlockQuote} dir="auto">
              {childrenOf(node)}
            </blockquote>
          );
        case 'ul':
          return (
            <ul className={css.List} dir="auto">
              {childrenOf(node)}
            </ul>
          );
        case 'ol': {
          const start = Number(attribs.start);
          return (
            <ol
              className={css.List}
              dir="auto"
              start={attribs.start && !Number.isNaN(start) ? Math.trunc(start) : undefined}
              type={attribs.type as ComponentPropsWithoutRef<'ol'>['type']}
            >
              {childrenOf(node)}
            </ol>
          );
        }
        case 'hr':
          return <hr className={css.Rule} />;
        case 'table':
          return (
            <div className={css.TableScroll} dir="auto">
              <table className={css.Table}>{childrenOf(node)}</table>
            </div>
          );
        case 'pre':
          return readCodeBlock(node);
        case 'code':
          return (
            <Text as="code" size="T300" className={css.Code}>
              <NotificationText
                text={extractTextFromChildren(node.children)}
                render={(part) => part}
                highlightRegex={highlightRegex}
              />
            </Text>
          );
        case 'a':
          return readLink(node);
        case 'img':
          return readPicture(node);
        case 'font':
        case 'span': {
          const reason = spoilerReason(node);
          if (reason !== undefined) return readSpoiler(node, reason);
          const { inner, className, style } = inColors(node, false);
          return (
            <span className={className} style={style}>
              {childrenOf(node, { ink: inner })}
            </span>
          );
        }
        default:
          return undefined;
      }
    };

    const options = readingWith(readText, readElement);
    return options;
  };
  return readerIn({ ink: {} });
};

/**
 * Shows cleaned HTML as `getHtmlParser` reads it. Where the direction of the
 * text changes anywhere in it, each of its links stands apart from that.
 */
export const parseMessageHtml = (cleanHtml: string, options: HTMLReactParserOptions): ReactNode => {
  const html = setsDirection(cleanHtml)
    ? cleanHtml.split('<a').join('<a data-apart="true"')
    : cleanHtml;
  return parse(separateSpoilers(html), options);
};
