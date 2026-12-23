/* eslint-disable no-use-before-define */
// Reads the text of messages, plain and formatted, into what the app shows for
// it: links, people and rooms, emoji, code, spoilers and pictures. Formatted
// text has been cleaned before (`utils/sanitize.ts`).

import React, {
  CSSProperties,
  ComponentPropsWithoutRef,
  KeyboardEvent,
  MouseEvent,
  ReactElement,
  ReactNode,
  memo,
  useId,
  useMemo,
  useState,
} from 'react';
import classNames from 'classnames';
import parse, { DOMNode, HTMLReactParserOptions, domToReact } from 'html-react-parser';
import { ChildNode, Element, Text as DomText, isTag, isText } from 'domhandler';
import { IntermediateRepresentation, Opts as LinkifyOpts, OptFn } from 'linkifyjs';
import { Box, Chip, Header, Icon, IconButton, Icons, Scroll, Text } from 'folds';
import { ErrorBoundary } from 'react-error-boundary';
import * as css from '../styles/CustomHtml.css';
import { NotificationText, useMentionHighlightSuppressed } from '../components/NotificationText';
import { nameApart } from '../components/nameApart';
import { CustomEmoji } from '../components/message/CustomEmoji';
import { InlinePicture } from '../components/message/InlinePicture';
import { ClosedSpoiler, Spoiler } from '../components/message/Spoiler';
import { usePushNotice } from '../hooks/useNotice';
import { useTimeoutToggle } from '../hooks/useTimeoutToggle';
import { copyToClipboard } from '../utils/dom';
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
  getMatrixToRoom,
  getMatrixToRoomEvent,
  getMatrixToUser,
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
    url: (value) => /^(?:https?|ftp|mailto|magnet):/i.test(value),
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
export const scaleSystemEmoji = (text: string): (string | ReactElement)[] =>
  findAndReplace<string | ReactElement, string>(
    text,
    ADDRESS_OR_EMOJI_REG_G,
    ({ 0: found, 1: emoji, index }) => (emoji ? emojiPiece(emoji, index ?? 0) : found),
    (part) => part
  );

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
  return parse(onlySpoilers(formattedHtml).replace(/\s+/g, ' ').trim(), options);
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

type MentionProps = ComponentPropsWithoutRef<'a'> & {
  'data-mention-id': string;
  /** It is about the user, or the room that is open. */
  highlight?: boolean;
  /** Its sender's own words are shown, as those of any other link. */
  plain?: boolean;
};
function Mention({ highlight, plain, children, ...props }: MentionProps) {
  const suppressed = useMentionHighlightSuppressed();
  const stands = (highlight && !plain && !suppressed) || undefined;
  return (
    <a
      {...props}
      className={plain ? undefined : css.Mention({ highlight: stands })}
      data-internal-mention="true"
      data-mention-highlight={stands}
    >
      {children}
    </a>
  );
}

type MentionCustomProps = ComponentPropsWithoutRef<'a'>;

/** What makes a link to a person or a room one of the app's own, given what to do when it is pressed. */
export const makeMentionCustomProps = (
  handler?: (evt: MouseEvent<HTMLElement> | KeyboardEvent<HTMLElement>) => void
): MentionCustomProps => ({
  ...OUTSIDE,
  role: 'link',
  tabIndex: handler ? 0 : -1,
  onClick: handler,
  onKeyDown: handler && onEnterOrSpace(handler),
});

type Named = { roomId?: string; name?: string };

/** The props of a link to a room or to a message in it, and that room as far as it is known. */
const roomLink = (
  context: MessageRenderContext,
  currentRoomId: string,
  href: string
): { props: MentionProps; room: Named; isMessage: boolean } | undefined => {
  const event = parseMatrixToRoomEvent(href);
  const target = event ?? parseMatrixToRoom(href);
  if (!target) return undefined;
  const { roomIdOrAlias, viaServers } = target;
  const room = context.room(roomIdOrAlias);
  return {
    props: {
      href: event
        ? getMatrixToRoomEvent(roomIdOrAlias, event.eventId, viaServers, event.threadRootId)
        : getMatrixToRoom(roomIdOrAlias, viaServers),
      highlight: !event && (room?.roomId ?? roomIdOrAlias) === currentRoomId,
      'data-mention-id': roomIdOrAlias,
      ...{
        'data-mention-event-id': event?.eventId,
        'data-mention-thread-id': event?.threadRootId,
        'data-mention-via': viaServers?.join(','),
      },
    },
    room: { roomId: room?.roomId ?? roomIdOrAlias, name: room?.name },
    isMessage: !!event,
  };
};

/**
 * A link to a person, a room or a message, called what they are called here;
 * undefined for any other link.
 */
export const renderMention = (
  context: MessageRenderContext,
  currentRoomId: string,
  href: string,
  customProps: MentionCustomProps
): ReactElement | undefined => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const name = context.memberName(userId) || getMxIdLocalPart(userId) || userId;
    return (
      <Mention
        {...customProps}
        href={getMatrixToUser(userId)}
        data-mention-id={userId}
        highlight={userId === context.userId}
      >
        @{context.liveMemberName?.(userId, name) ?? nameApart(name)}
      </Mention>
    );
  }
  const link = roomLink(context, currentRoomId, href);
  if (!link) return undefined;
  const { props, room, isMessage } = link;
  return (
    <Mention {...customProps} {...props}>
      {isMessage && 'Message: '}
      {room.name ? '#' : props['data-mention-id']}
      {room.name && nameApart(room.name)}
    </Mention>
  );
};

/** Draws the addresses found in a text, those of people and rooms by `mention`. */
export const factoryRenderLinkifyWithMention = (
  mention: (href: string) => ReactElement | undefined
): OptFn<(ir: IntermediateRepresentation) => unknown> =>
  function drawLink(link) {
    const { tagName, attributes, content } = link;
    const { href } = attributes;
    const found =
      tagName === 'a' && typeof href === 'string' && testMatrixTo(href) ? mention(href) : undefined;
    return found ?? React.createElement(tagName, attributes, content);
  };

/* Code */

/** A longer block is folded at first. */
const FOLDED_LINES = 14;

/** Whether a title says no more than what file the code is from. */
const isFileName = (title: string): boolean =>
  title.length <= 200 && /^[^\s:\p{C}]*\.[^\s:/.\p{C}]+$/u.test(title);

const codeTitle = (code: string, language: string | undefined): string => {
  const named = language ?? surelyIn(code);
  if (!named) return 'Code';
  // A name nobody knows is shown as it is, if it is one.
  return languageTitle(named) ?? (/^[\w.+#-]{1,40}$/.test(named) ? named : 'Code');
};

type CodeBlockProps = {
  code: string;
  language?: string;
  /** What its sender calls it. */
  label?: string;
  highlightRegex?: RegExp;
};
const CodeBlock = memo(({ code, language, label, highlightRegex }: CodeBlockProps) => {
  const id = useId();
  const [open, setOpen] = useState(false);
  const [copied, setCopied] = useTimeoutToggle();
  const pushNotice = usePushNotice();
  const file = label && isFileName(label) ? label : undefined;
  const title = useMemo(() => file ?? codeTitle(code, language), [file, code, language]);
  const lines = useMemo(() => countLines(code) - (code.endsWith('\n') ? 1 : 0), [code]);
  const long = lines > FOLDED_LINES;

  const copy = async () => {
    if (await copyToClipboard(code)) setCopied();
    else pushNotice('Could not copy the code.', 'error');
  };

  return (
    <Text as="pre" size="T400" className={css.CodeBlock}>
      <Header variant="SurfaceVariant" size="300" className={css.CodeBlockHeader} data-copy="skip">
        <Box grow="Yes" alignItems="Center" gap="200" style={{ minWidth: 0 }}>
          <Text as="span" size="L400" truncate className={file && css.CodeBlockFile}>
            {title}
          </Text>
          {long && (
            <Text as="span" size="T200" priority="300" style={{ flexShrink: 0 }}>
              {`${lines} lines`}
            </Text>
          )}
        </Box>
        <Chip
          variant={copied ? 'Success' : 'SurfaceVariant'}
          radii="300"
          style={{ flexShrink: 0 }}
          onClick={copy}
          before={copied && <Icon size="50" src={Icons.Check} />}
        >
          <Text as="span" size="B300">
            {copied ? 'Copied' : 'Copy'}
          </Text>
        </Chip>
        {long && (
          <IconButton
            size="300"
            variant="SurfaceVariant"
            radii="300"
            aria-label="Show all lines"
            aria-expanded={open}
            aria-controls={id}
            onClick={() => setOpen(!open)}
          >
            <Icon size="50" src={open ? Icons.ChevronTop : Icons.ChevronBottom} />
          </IconButton>
        )}
      </Header>
      <Scroll
        id={id}
        className={classNames(css.CodeBlockScroll, long && !open && css.CodeBlockFolded)}
        direction="Both"
        variant="SurfaceVariant"
        size="300"
        visibility="Hover"
        hideTrack
        data-code-scroll
      >
        <div className={css.CodeBlockInternal}>
          <ErrorBoundary fallback={<code>{code}</code>}>
            <CodeText
              className={language && `language-${language}`}
              code={code}
              language={language}
              highlightRegex={highlightRegex}
            />
          </ErrorBoundary>
        </div>
      </Scroll>
    </Text>
  );
});
CodeBlock.displayName = 'CodeBlock';

/* Colors */

const THEME_NAMES: Theme[] = ['light', 'dark'];

/** The color for a text in each theme, as the variables of the class `Ink`. */
const inkStyle = (ink: Ink): CSSProperties =>
  Object.fromEntries(
    THEME_NAMES.map((theme) => [`--ink-${theme}`, readableColor(ink, theme) ?? ink.color]).filter(
      ([, shown]) => shown !== undefined
    )
  );

/** The same for a link, which has a color of its own in each theme. */
const linkInkStyle = (background: string): CSSProperties =>
  Object.fromEntries(
    THEME_NAMES.map((theme) => {
      const { link } = THEMES[theme];
      return [`--ink-${theme}`, readableColor({ color: link, background }, theme) ?? link];
    })
  );

/* Formatted text */

const HEADINGS = {
  h1: { as: 'h3', size: 'H2' },
  h2: { as: 'h4', size: 'H3' },
  h3: { as: 'h5', size: 'H4' },
  h4: { as: 'h6', size: 'H5' },
  h5: { as: 'h6', size: 'H6' },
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
  /** It is in a link, whose words change the direction of what follows or not. */
  link?: { turns: boolean };
};

/** How to read cleaned HTML for a room; made once for all of its messages. */
export const getHtmlParser = (
  context: MessageRenderContext,
  roomId: string,
  { linkifyOpts, highlightRegex, handleMentionClick }: ParserOptions
): HTMLReactParserOptions => {
  const mentionProps = makeMentionCustomProps(handleMentionClick);

  const readerIn = (around: Around): HTMLReactParserOptions => {
    const { ink, link } = around;

    const childrenOf = (node: Element, within?: Partial<Around>): ReactNode =>
      domToReact(node.children as DOMNode[], within ? readerIn({ ...around, ...within }) : options);

    const readText = (node: DomText): ReactElement => (
      <NotificationText
        text={node.data}
        node={node}
        render={link?.turns ? (part) => scaleSystemEmoji(inWrittenOrder(part)) : scaleSystemEmoji}
        linkifyOpts={link ? undefined : linkifyOpts}
        highlightRegex={highlightRegex}
      />
    );

    const readLink = (node: Element): ReactElement => {
      const { href } = node.attribs;
      const words = extractTextFromChildren(node.children);
      const turns = setsDirection(words);
      const apart = { 'data-apart': turns || undefined };
      const children = () => childrenOf(node, { link: { turns } });
      if (!href) return <a {...apart}>{children()}</a>;

      if (testMatrixTo(href)) {
        const own = roomLink(context, roomId, href);
        if (own && saysMoreThanRoom(words, own.room.name)) {
          return (
            <Mention {...mentionProps} {...own.props} {...apart} plain>
              {children()}
            </Mention>
          );
        }
        const mention = renderMention(context, roomId, href, mentionProps);
        if (mention) return mention;
      }

      const other = otherAddress(words, href);
      return (
        <a
          href={href}
          {...OUTSIDE}
          {...apart}
          title={other}
          data-other-address={other && true}
          className={ink.background && css.Ink}
          style={ink.background ? linkInkStyle(ink.background) : undefined}
        >
          {children()}
        </a>
      );
    };

    /** The look of an element with colors of its own, and the colors of what is in it. */
    const colorsOf = ({ name, attribs }: Element, inSpoiler: boolean) => {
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
      return {
        inner,
        className: css.Ink,
        style: { ...inkStyle(inner), backgroundColor: background },
      };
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
          language={attribs?.class?.replace(/^language-/, '')}
          label={attribs?.['data-label']}
          highlightRegex={highlightRegex}
        />
      );
    };

    const readPicture = ({ attribs }: Element): ReactElement => {
      const { src, alt, title, width, height } = attribs;
      const picture = { mxc: src, roomId, alt, title };
      if (!src?.startsWith('mxc://')) return <span>{alt}</span>;
      return attribs['data-mx-emoticon'] !== undefined ? (
        <CustomEmoji {...picture} />
      ) : (
        <InlinePicture {...picture} width={width} height={height} />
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
          const type = /^[1aAiI]$/.test(attribs.type) ? attribs.type : undefined;
          return (
            <ol
              className={css.List}
              dir="auto"
              start={/^-?\d{1,9}$/.test(attribs.start) ? Number(attribs.start) : undefined}
              type={type as ComponentPropsWithoutRef<'ol'>['type']}
            >
              {childrenOf(node)}
            </ol>
          );
        }
        case 'hr':
          return <hr className={css.Rule} />;
        case 'summary':
          return <summary className={css.Summary}>{childrenOf(node)}</summary>;
        case 'table':
          return (
            <Scroll
              className={css.TableScroll}
              direction="Horizontal"
              size="300"
              visibility="Hover"
              hideTrack
            >
              <table className={css.Table}>{childrenOf(node)}</table>
            </Scroll>
          );
        case 'pre':
          return readCodeBlock(node);
        case 'code':
          return (
            <code className={css.Code}>
              <NotificationText
                text={extractTextFromChildren(node.children)}
                render={(part) => part}
                highlightRegex={highlightRegex}
              />
            </code>
          );
        case 'a':
          return readLink(node);
        case 'img':
          return readPicture(node);
        case 'strike':
          return <s>{childrenOf(node)}</s>;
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

/** Shows cleaned HTML as `getHtmlParser` reads it. */
export const parseMessageHtml = (cleanHtml: string, options: HTMLReactParserOptions): ReactNode =>
  parse(separateSpoilers(cleanHtml), options);
