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
  const options: HTMLReactParserOptions = {
    replace: (node) => {
      if (isText(node as ChildNode)) return <>{scaleSystemEmoji((node as DomText).data)}</>;
      const reason = spoilerReason(node as ChildNode);
      if (reason === undefined) return undefined;
      return (
        <ClosedSpoiler reason={reason || undefined}>
          {domToReact((node as Element).children as DOMNode[], options)}
        </ClosedSpoiler>
      );
    },
  };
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
function PersonMention({ isReader, children, ...props }: LinkProps & { isReader: boolean }) {
  const suppressed = useMentionHighlightSuppressed();
  const highlight = isReader && !suppressed;
  return (
    <a
      {...props}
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
  const message = event?.threadRootId ? 'Thread message: ' : 'Message: ';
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
    return (
      <PersonMention
        {...customProps}
        href={href}
        data-mention-id={userId}
        isReader={userId === context.userId}
      >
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

/** The first language that a class names. */
const languageIn = (className: string | undefined): string | undefined =>
  className?.split(' ')[0].replace(/^language-/, '') || undefined;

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
  const [copied, setCopied] = useTimeoutToggle();
  const language = languageIn(className);

  const known = useMemo(() => {
    const name = language ?? surelyIn(code);
    return name && languageTitle(name);
  }, [code, language]);
  // A language nobody knows is called as its sender calls it, if that is a name.
  const unknown = language && !known && /^[\w+#.-]{1,24}$/.test(language) ? language : undefined;
  const given = label && isFileName(label) ? label : unknown;

  const lines = useMemo(() => countLines(code), [code]);
  const long = lines > FOLDED_LINES;
  // The end of the last line begins no other.
  const shownLines = code.endsWith('\n') ? lines - 1 : lines;

  const copy = () => {
    copyToClipboard(code);
    setCopied();
  };

  return (
    <Text as="pre" size="T300" className={css.CodeBlock}>
      <Header size="400" className={css.CodeBlockHeader} data-copy="skip">
        <Box grow="Yes" alignItems="Center" gap="200">
          <Text size="L400" truncate className={given && css.CodeBlockFile}>
            {given ?? known ?? 'Code'}
          </Text>
          {long && (
            <Text size="T200" priority="300" style={{ flexShrink: 0 }}>
              {`${shownLines} lines`}
            </Text>
          )}
        </Box>
        <Box shrink="No" alignItems="Center" gap="200">
          <Chip
            variant={copied ? 'Success' : 'Surface'}
            fill="None"
            radii="Pill"
            onClick={copy}
            before={copied && <Icon size="50" src={Icons.Check} />}
          >
            <Text size="B300">{copied ? 'Copied' : 'Copy'}</Text>
          </Chip>
          {long && (
            <IconButton
              size="300"
              variant="SurfaceVariant"
              radii="300"
              outlined
              aria-label="Show all lines"
              aria-expanded={open}
              aria-controls={id}
              onClick={() => setOpen(!open)}
            >
              <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} />
            </IconButton>
          )}
        </Box>
      </Header>
      <Scroll
        className={classNames(long && !open && css.CodeBlockFolded)}
        style={long ? { paddingBottom: config.space.S400 } : undefined}
        direction="Both"
        variant="SurfaceVariant"
        size="300"
        visibility="Hover"
        hideTrack
        data-code-scroll
      >
        <div id={id} className={css.CodeBlockInternal}>
          <ErrorBoundary fallback={<code>{code}</code>}>
            <CodeText
              className={className}
              code={code}
              language={language}
              highlightRegex={highlightRegex}
            />
          </ErrorBoundary>
        </div>
      </Scroll>
      {long && !open && <div className={css.CodeBlockShadow} />}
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

/** The look of an element that stands in these colors. */
const inkLook = (ink: Ink) => {
  const { background } = ink;
  return {
    className: classNames(css.Ink, background && css.InkLinks),
    style: {
      ...byTheme('ink', (theme) => readableColor(ink, theme) ?? ink.color),
      ...(background && {
        ...byTheme('ink-link', (theme) => {
          const { link } = THEMES[theme];
          return readableColor({ color: link, background }, theme) ?? link;
        }),
        backgroundColor: background,
      }),
    },
  };
};

/* Formatted text */

/** In what size custom emoji are asked for, in pixels. */
const EMOJI_SIZE = 64;

const HEADINGS = {
  h1: { as: 'h3', size: 'H2' },
  h2: { as: 'h4', size: 'H3' },
  h3: { as: 'h5', size: 'H4' },
  h4: { as: 'h6', size: 'H4' },
  h5: { as: 'h6', size: 'H5' },
  h6: { as: 'h6', size: 'H6' },
} as const;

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
/** What a part of a message stands in. */
type Around = {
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

  const readerIn = (around: Around): HTMLReactParserOptions => {
    const { ink, inLink } = around;

    const childrenOf = (node: Element, within?: Partial<Around>): ReactNode =>
      domToReact(node.children as DOMNode[], within ? readerIn({ ...around, ...within }) : options);

    const readText = (node: DomText): ReactElement => (
      <NotificationText
        text={node.data}
        node={node}
        // An address in a link is a part of it.
        render={inLink ? (part) => scaleSystemEmoji(inWrittenOrder(part)) : scaleSystemEmoji}
        linkifyOpts={inLink ? undefined : linkifyOpts}
        highlightRegex={highlightRegex}
      />
    );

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
    const colorsOf = (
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
      return { inner, ...inkLook(inner) };
    };

    const readSpoiler = (node: Element, reason: string): ReactElement => {
      const { inner, className, style } = colorsOf(node, true);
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
        children = parseMessageHtml(inside, readerIn({ ...around, ink: inner }));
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
      const picture = { mxc: src, roomId, alt, title };
      return attribs['data-mx-emoticon'] !== undefined ? (
        <CustomEmoji {...picture} size={EMOJI_SIZE} />
      ) : (
        <InlinePicture key={src} {...picture} width={width} height={height} />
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
        case 'h6':
          return (
            <Text {...HEADINGS[name]} className={css.Heading}>
              {childrenOf(node)}
            </Text>
          );
        case 'p':
          return <p className={css.Paragraph}>{childrenOf(node)}</p>;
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
          const { inner, className, style } = colorsOf(node, false);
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

    const options: HTMLReactParserOptions = {
      replace: (dom) => {
        const node = dom as ChildNode;
        if (isTag(node)) return readElement(node);
        if (!isText(node)) return undefined;
        // Between the rows of a table no text may stand, not even a space.
        const between = node.parent && isTag(node.parent) && /^t(?:able|head|body|r)$/;
        if (between && between.test((node.parent as Element).name) && !node.data.trim())
          return undefined;
        return readText(node);
      },
    };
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
