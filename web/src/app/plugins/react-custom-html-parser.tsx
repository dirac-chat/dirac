/* eslint-disable jsx-a11y/alt-text */
import React, {
  CSSProperties,
  ComponentProps,
  ComponentPropsWithoutRef,
  ReactEventHandler,
  ReactNode,
  useId,
  useMemo,
  useState,
} from 'react';
import parse, {
  Element,
  Text as DOMText,
  DOMNode,
  HTMLReactParserOptions,
  attributesToProps,
  domToReact,
} from 'html-react-parser';
import classNames from 'classnames';
import { Box, Chip, config, Header, Icon, IconButton, Icons, Scroll, Text, toRem } from 'folds';
import { IntermediateRepresentation, Opts as LinkifyOpts, OptFn } from 'linkifyjs';
import { ErrorBoundary } from 'react-error-boundary';
import { ChildNode } from 'domhandler';
import { codeBlockAttribs, extractTextFromChildren, spoilerReason } from './htmlNodes';
import { CustomEmoji } from '../components/message/CustomEmoji';
import { InlinePicture } from '../components/message/InlinePicture';
import { ClosedSpoiler, Spoiler } from '../components/message/Spoiler';
import { nameApart } from '../components/nameApart';
import { NotificationText, useMentionHighlightSuppressed } from '../components/NotificationText';
import * as css from '../styles/CustomHtml.css';
import { getMxIdLocalPart } from '../utils/matrix';
import { SPOILER_INSIDE, onlySpoilers, separateSpoilers } from '../utils/spoilers';
import { inWrittenOrder, otherAddress, saysMoreThanRoom, setsDirection } from '../utils/linkWords';
import { withFewPictures } from '../utils/messagePictures';
import { Ink, THEMES, namedColor, readableColor } from '../utils/textColors';
import { ADDRESS_OR_EMOJI_REG_G, sanitizeForRegex } from '../utils/regex';
import { getHexcodeForEmoji, getShortcodeFor } from './emoji';
import { findAndReplace } from '../utils/findAndReplace';
import {
  parseMatrixToRoom,
  parseMatrixToRoomEvent,
  parseMatrixToUser,
  testMatrixTo,
} from './matrix-to';
import { onEnterOrSpace } from '../utils/keyboard';
import { copyToClipboard, tryDecodeURIComponent } from '../utils/dom';
import { useTimeoutToggle } from '../hooks/useTimeoutToggle';
import { CodeText } from './code-colors/CodeText';
import { countLines, languageTitle } from './code-colors/colored';
import { surelyIn } from './code-colors/surely';

export const LINKIFY_OPTS: LinkifyOpts = {
  attributes: {
    target: '_blank',
    rel: 'noreferrer noopener',
  },
  validate: {
    url: (value) => /^(https|http|ftp|mailto|magnet)?:/.test(value),
  },
  ignoreTags: ['span'],
};

export const makeMentionCustomProps = (
  handleMentionClick?: ReactEventHandler<HTMLElement>
): ComponentPropsWithoutRef<'a'> =>
  ({
    style: { cursor: 'pointer' },
    target: '_blank',
    rel: 'noreferrer noopener',
    role: 'link',
    'data-internal-mention': handleMentionClick ? 'true' : undefined,
    tabIndex: handleMentionClick ? 0 : -1,
    onKeyDown: handleMentionClick ? onEnterOrSpace(handleMentionClick) : undefined,
    onClick: handleMentionClick,
  } as ComponentPropsWithoutRef<'a'>);

/**
 * What rendering a message needs to know about the account and its rooms:
 * who the user is, what rooms and members are called, and where media loads
 * from.
 */
export type MessageRenderContext = {
  userId: string | null;
  /** A room the account is in, by ID or alias. */
  room(roomIdOrAlias: string): { roomId: string; name: string } | undefined;
  /** The display name of a member of the room the message is shown in. */
  memberName(userId: string): string | undefined;
  /**
   * Draws a mentioned member's name so that it follows the member (it arrives
   * with the member list, or changes); `fallback` is the name known now, or
   * the user ID's local part. Without it the name is `memberName` as drawn.
   */
  renderMemberName?(userId: string, fallback: string): ReactNode;
  /** The address an `mxc://` URI loads from. */
  mediaUrl(mxcUrl: string): string | null;
};

function UserMentionPill({
  href,
  userId,
  selfHighlight,
  label,
  customProps,
}: {
  href: string;
  userId: string;
  selfHighlight: boolean;
  label: ReactNode;
  customProps: ComponentPropsWithoutRef<'a'>;
}) {
  const suppressed = useMentionHighlightSuppressed();
  const highlighted = selfHighlight && !suppressed;
  return (
    <a
      href={href}
      {...customProps}
      className={css.Mention({ highlight: highlighted })}
      data-mention-id={userId}
      data-mention-highlight={highlighted ? 'true' : undefined}
    >
      @{label}
    </a>
  );
}

/** What a link says, as text and as it is shown. */
type LinkWords = { text: string; shown: () => ReactNode };

/**
 * A link to a person, a room or a message as a mention: it always says whom or
 * what it leads to, by the name they have here or else their ID. A link to a
 * room or a message whose own words say more than that stays a link.
 */
export const renderMention = (
  context: MessageRenderContext,
  currentRoomId: string | undefined,
  href: string,
  customProps: ComponentPropsWithoutRef<'a'>,
  words?: LinkWords
) => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const label = context.renderMemberName
      ? context.renderMemberName(
          userId,
          context.memberName(userId) ?? getMxIdLocalPart(userId) ?? userId
        )
      : nameApart(context.memberName(userId) ?? getMxIdLocalPart(userId) ?? userId);
    return (
      <UserMentionPill
        href={href}
        userId={userId}
        selfHighlight={context.userId === userId}
        label={label}
        customProps={customProps}
      />
    );
  }

  const toRoom = parseMatrixToRoom(href);
  const toEvent = toRoom ? undefined : parseMatrixToRoomEvent(href);
  const target = toRoom ?? toEvent;
  if (!target) return undefined;

  const { roomIdOrAlias, viaServers } = target;
  const room = context.room(roomIdOrAlias);
  const mentionId = room?.roomId ?? roomIdOrAlias;
  const linkProps = {
    href,
    ...customProps,
    'data-mention-id': mentionId,
    'data-mention-event-id': toEvent?.eventId,
    'data-mention-thread-root-id': toEvent?.threadRootId,
    'data-mention-via': viaServers?.join(','),
  };
  if (words && saysMoreThanRoom(words.text, room?.name)) {
    return <a {...linkProps}>{words.shown()}</a>;
  }
  const name = nameApart(room ? `#${room.name}` : roomIdOrAlias);
  return (
    <a {...linkProps} className={css.Mention({ highlight: currentRoomId === mentionId })}>
      {toEvent && (toEvent.threadRootId ? 'Thread message: ' : 'Message: ')}
      {name}
    </a>
  );
};

export const factoryRenderLinkifyWithMention = (
  mentionRender: (href: string) => React.JSX.Element | undefined
): OptFn<(ir: IntermediateRepresentation) => any> => {
  const render: OptFn<(ir: IntermediateRepresentation) => any> = ({
    tagName,
    attributes,
    content,
  }) => {
    if (tagName === 'a' && testMatrixTo(tryDecodeURIComponent(attributes.href))) {
      const mention = mentionRender(tryDecodeURIComponent(attributes.href));
      if (mention) return mention;
    }

    return <a {...attributes}>{content}</a>;
  };
  return render;
};

/** So many emoji of a text have elements of their own; the others stay in its words. */
const MOST_SCALED = 1000;

export const scaleSystemEmoji = (text: string): (string | React.JSX.Element)[] => {
  const parts: (string | React.JSX.Element)[] = [];
  let end = 0;
  Array.from(text.matchAll(ADDRESS_OR_EMOJI_REG_G)).forEach(({ 1: emoji, index = 0 }) => {
    if (!emoji || parts.length >= 2 * MOST_SCALED) return;
    parts.push(text.slice(end, index));
    parts.push(
      <span key={`scaleSystemEmoji-${parts.length}`} className={css.EmoticonBase}>
        <span className={css.Emoticon()} title={getShortcodeFor(getHexcodeForEmoji(emoji))}>
          {emoji}
        </span>
      </span>
    );
    end = index + emoji.length;
  });
  parts.push(text.slice(end));
  return parts;
};

/** The same for the words of a link. */
export const scaleLinkEmoji = (text: string) => scaleSystemEmoji(inWrittenOrder(text));

// Render a reply preview from a formatted body, keeping spoiler contents
// censored. The plain `body` has no spoiler markup, so deriving the preview
// from it would leak spoilered text. We strip the formatted body down to plain
// text plus spoiler spans, then render those spans hidden and non-interactive.
export const scaleSystemEmojiWithSpoilers = (formattedBody: string): ReactNode => {
  const opts: HTMLReactParserOptions = {
    replace: (domNode) => {
      if (domNode instanceof DOMText) {
        return <>{scaleSystemEmoji(domNode.data)}</>;
      }
      const reason = spoilerReason(domNode);
      if (reason !== undefined) {
        return (
          <ClosedSpoiler reason={reason}>
            {domToReact((domNode as Element).children as DOMNode[], opts)}
          </ClosedSpoiler>
        );
      }
      return undefined;
    },
  };

  return parse(onlySpoilers(formattedBody), opts);
};

/** Matches any of these texts, each taken literally; an empty one matches nothing. */
export const makeHighlightRegex = (highlights: string[]): RegExp | undefined => {
  // An empty alternative would match everywhere without getting ahead: endlessly.
  const pattern = highlights.filter(Boolean).map(sanitizeForRegex).join('|');
  if (!pattern) return undefined;
  return new RegExp(pattern, 'gi');
};

export const highlightText = (
  regex: RegExp,
  data: (string | React.JSX.Element)[]
): (string | React.JSX.Element)[] =>
  data.flatMap((text) => {
    if (typeof text !== 'string') return text;

    return findAndReplace(
      text,
      regex,
      (match, pushIndex) => (
        <span key={`highlight-${pushIndex}`} className={css.highlightText}>
          {match[0]}
        </span>
      ),
      (txt) => txt
    );
  });

/** The name of the language in the class of a `code` element. */
const languageOfClass = (className: string | undefined): string | undefined =>
  className?.split(' ')[0].replace(/^language-/, '') || undefined;

// Letters, digits and signs that show, with a dot between them.
const FILE_NAME =
  /^(?!.*[\u115F\u1160\u2800\u3164\uFFA0])[\p{L}\p{M}\p{N}\p{P}\p{S}]+\.[\p{L}\p{N}_+~-]+$/u;
const LANGUAGE_NAME = /^[\w+#.-]{1,24}$/;

export function CodeBlock({ children, content }: { children: ChildNode[]; content: ReactNode }) {
  const attribs = codeBlockAttribs(children);
  const label = attribs?.['data-label'];
  const language = languageOfClass(attribs?.class);
  const contentId = useId();

  const LINE_LIMIT = 14;
  const [largeCodeBlock, lines, known] = useMemo(() => {
    const code = extractTextFromChildren(children);
    const name = language ?? surelyIn(code);
    const count = countLines(code);
    return [
      count > LINE_LIMIT,
      // The end of the last line starts no other.
      code.endsWith('\n') ? count - 1 : count,
      name && languageTitle(name),
    ];
  }, [children, language]);
  // What the sender calls it: its file, or a language not known here.
  let given = known || !language || !LANGUAGE_NAME.test(language) ? undefined : language;
  if (label && FILE_NAME.test(label)) given = label;

  const [expanded, setExpand] = useState(false);
  const [copied, setCopied] = useTimeoutToggle();

  const handleCopy = () => {
    copyToClipboard(extractTextFromChildren(children));
    setCopied();
  };

  const toggleExpand = () => {
    setExpand(!expanded);
  };

  return (
    <Text size="T300" as="pre" className={css.CodeBlock}>
      <Header data-copy="skip" variant="Surface" size="400" className={css.CodeBlockHeader}>
        <Box grow="Yes" alignItems="Center" gap="200">
          <Text size="L400" truncate className={given && css.CodeBlockName}>
            {given ?? known ?? 'Code'}
          </Text>
          {largeCodeBlock && (
            <Text className={css.CodeBlockLines} size="T200" priority="300">
              {`${lines} lines`}
            </Text>
          )}
        </Box>
        <Box shrink="No" alignItems="Center" gap="200">
          <Chip
            variant={copied ? 'Success' : 'Surface'}
            fill="None"
            radii="Pill"
            onClick={handleCopy}
            before={copied && <Icon size="50" src={Icons.Check} />}
          >
            <Text size="B300">{copied ? 'Copied' : 'Copy'}</Text>
          </Chip>
          {largeCodeBlock && (
            <IconButton
              size="300"
              variant="SurfaceVariant"
              outlined
              radii="300"
              onClick={toggleExpand}
              aria-label="Show all lines"
              aria-expanded={expanded}
              aria-controls={contentId}
            >
              <Icon size="50" src={expanded ? Icons.ChevronTop : Icons.ChevronBottom} />
            </IconButton>
          )}
        </Box>
      </Header>
      <Scroll
        data-code-scroll
        style={{
          maxHeight: largeCodeBlock && !expanded ? toRem(300) : undefined,
          paddingBottom: largeCodeBlock ? config.space.S400 : undefined,
        }}
        direction="Both"
        variant="SurfaceVariant"
        size="300"
        visibility="Hover"
        hideTrack
      >
        <div id={contentId} className={css.CodeBlockInternal}>
          {content}
        </div>
      </Scroll>
      {largeCodeBlock && !expanded && <Box className={css.CodeBlockBottomShadow} />}
    </Text>
  );
}

/**
 * How the headings of a message show, and which they are on the page: below
 * the page's own, which are of the first two levels.
 */
const HEADINGS: Partial<
  Record<string, { as: 'h3' | 'h4' | 'h5' | 'h6'; size: ComponentProps<typeof Text>['size'] }>
> = {
  h1: { as: 'h3', size: 'H2' },
  h2: { as: 'h4', size: 'H3' },
  h3: { as: 'h5', size: 'H4' },
  h4: { as: 'h6', size: 'H4' },
  h5: { as: 'h6', size: 'H5' },
  h6: { as: 'h6', size: 'H6' },
};

/** The colors an element of a message was given; cleaned HTML has them as digits. */
const colorsOf = ({ name, attribs }: Element): Ink => {
  const { style = '', color } = attribs;
  return {
    color:
      style.match(/(?:^|;)\s*color:\s*(#\w+)/)?.[1] ??
      (name === 'font' && color ? namedColor(color) : undefined),
    background: style.match(/background-color:\s*(#\w+)/)?.[1],
  };
};

/** The colors of the text in an element and behind it, `around` those of the text it is in. */
const inkIn = (element: Element, around: Ink): Ink => {
  let color: string | undefined;
  let behind: Ink | undefined;
  for (let up: DOMNode | null = element; up && !(color && behind); up = up.parent as DOMNode) {
    if (up instanceof Element) {
      const own = colorsOf(up);
      color ??= own.color;
      if (!behind && own.background) behind = { background: own.background };
      else if (!behind && spoilerReason(up) !== undefined) behind = { inSpoiler: true };
    }
  }
  return { ...(behind ?? around), color: color ?? around.color };
};

/** How text in these colors is shown: as its sender chose, or so that it can be read. */
const inkStyle = (ink: Ink): { className?: string; style: CSSProperties } => {
  const { color, background } = ink;
  const readable = (['light', 'dark'] as const).map((theme) => ({
    text: readableColor(ink, theme),
    link: background && readableColor({ ...ink, color: THEMES[theme].link }, theme),
  }));
  const [light, dark] = readable;
  if (!readable.some(({ text, link }) => text || link))
    return { style: { color, backgroundColor: background } };
  return {
    className: css.OwnInk,
    style: {
      backgroundColor: background,
      '--ink-light': light.text ?? color ?? 'currentcolor',
      '--ink-dark': dark.text ?? color ?? 'currentcolor',
      '--ink-link-light': light.link ?? THEMES.light.link,
      '--ink-link-dark': dark.link ?? THEMES.dark.link,
    } as CSSProperties,
  };
};

const BLOCK = /<(?:blockquote|details|div|h[1-6]|hr|ol|p|pre|table|ul)[ >/]/;
const PICTURE = /<img(?![^>]* data-mx-emoticon)/;
/** What a spoiler has to have room for, from the HTML it carries or else from its nodes. */
const heldBy = (
  html: string | undefined,
  children: DOMNode[]
): 'blocks' | 'picture' | undefined => {
  if (html && BLOCK.test(html)) return 'blocks';
  const picture = (node: DOMNode): boolean =>
    node instanceof Element &&
    ((node.name === 'img' && !('data-mx-emoticon' in node.attribs)) ||
      (node.children as DOMNode[]).some(picture));
  return (html ? PICTURE.test(html) : children.some(picture)) ? 'picture' : undefined;
};

/** Where a part of a message stands that is read by itself. */
type Around = { link: boolean; ink: Ink };

/** Cleaned HTML as it is shown. */
export const parseMessageHtml = (cleaned: string, options: HTMLReactParserOptions): ReactNode => {
  const clean = withFewPictures(cleaned);
  return parse(
    separateSpoilers(
      setsDirection(clean) ? clean.replace(/<a(?=[ >])/g, '<a data-apart="true"') : clean
    ),
    options
  );
};

const isWithin = (node: DOMNode, name: string): boolean => {
  for (let up = node.parent; up; up = up.parent) {
    if ('name' in up && up.name === name) return true;
  }
  return false;
};

type HtmlParserParams = {
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
  handleMentionClick?: ReactEventHandler<HTMLElement>;
  useAuthentication?: boolean;
};

export const getHtmlParser = (
  context: MessageRenderContext,
  roomId: string | undefined,
  params: HtmlParserParams
): HTMLReactParserOptions => {
  const renderPlainText = (text: string) => text;
  const renderBlockCode = (code: string, props: ComponentPropsWithoutRef<'code'>) => (
    <ErrorBoundary fallback={<code {...props}>{code}</code>}>
      <CodeText
        {...props}
        code={code}
        language={languageOfClass(props.className)}
        highlightRegex={params.highlightRegex}
      />
    </ErrorBoundary>
  );
  const optionsWithin = (around: Around): HTMLReactParserOptions => {
    const opts: HTMLReactParserOptions = {
      replace: (domNode) => {
        if (domNode instanceof Element && 'name' in domNode) {
          const { name, attribs } = domNode;
          // An element parsed from HTML holds only these kinds of nodes.
          const children = domNode.children as DOMNode[];
          // The attributes read below come from the HTML as text.
          const props = attributesToProps(attribs) as ReturnType<typeof attributesToProps> &
            Record<string, string>;

          const heading = HEADINGS[name];
          if (heading) {
            return (
              <Text {...props} as={heading.as} className={css.Heading} size={heading.size}>
                {domToReact(children, opts)}
              </Text>
            );
          }

          if (name === 'p') {
            return (
              <Text
                {...props}
                className={classNames(css.Paragraph, css.MarginSpaced)}
                size="Inherit"
              >
                {domToReact(children, opts)}
              </Text>
            );
          }

          if (name === 'pre') {
            const codeAttribs = codeBlockAttribs(children);
            const codeProps = codeAttribs ? attributesToProps(codeAttribs) : {};
            return (
              <CodeBlock content={renderBlockCode(extractTextFromChildren(children), codeProps)}>
                {children}
              </CodeBlock>
            );
          }

          if (name === 'blockquote') {
            return (
              <Text {...props} dir="auto" size="Inherit" as="blockquote" className={css.BlockQuote}>
                {domToReact(children, opts)}
              </Text>
            );
          }

          if (name === 'ul') {
            return (
              <ul {...props} dir="auto" className={css.List}>
                {domToReact(children, opts)}
              </ul>
            );
          }
          if (name === 'ol') {
            return (
              <ol {...props} dir="auto" className={css.List}>
                {domToReact(children, opts)}
              </ol>
            );
          }

          if (name === 'table') {
            return (
              <div dir="auto" className={css.TableScroll}>
                <table {...props} className={css.Table}>
                  {domToReact(children, opts)}
                </table>
              </div>
            );
          }

          if (name === 'code') {
            return (
              <Text as="code" size="T300" {...props} className={css.Code}>
                <NotificationText
                  text={extractTextFromChildren(children)}
                  render={renderPlainText}
                  highlightRegex={params.highlightRegex}
                />
              </Text>
            );
          }

          if (name === 'a' && props.href) {
            const text = extractTextFromChildren(children);
            const href = tryDecodeURIComponent(props.href);
            const mention =
              testMatrixTo(href) &&
              renderMention(
                context,
                roomId,
                href,
                {
                  ...makeMentionCustomProps(params.handleMentionClick),
                  ...('data-apart' in props && { 'data-apart': true }),
                },
                { text, shown: () => domToReact(children, opts) }
              );
            if (mention) return mention;

            const other = otherAddress(text, props.href);
            if (other) {
              return (
                <a {...props} title={other} data-other-address="true">
                  {domToReact(children, opts)}
                </a>
              );
            }
          }

          const reason = spoilerReason(domNode);
          if (reason !== undefined) {
            const inside = props[SPOILER_INSIDE];
            const ink = inkIn(domNode, around.ink);
            return (
              <Spoiler reason={reason} holds={heldBy(inside, children)} {...inkStyle(ink)}>
                {inside === undefined
                  ? domToReact(children, opts)
                  : parseMessageHtml(
                      inside,
                      optionsWithin({ link: around.link || isWithin(domNode, 'a'), ink })
                    )}
              </Spoiler>
            );
          }

          if (name === 'span' || name === 'font') {
            const { color, background } = colorsOf(domNode);
            if (color || background || props.color) {
              return React.createElement(
                name,
                {
                  ...props,
                  color: undefined,
                  ...(color || background ? inkStyle(inkIn(domNode, around.ink)) : {}),
                },
                domToReact(children, opts)
              );
            }
          }

          if (name === 'img') {
            const htmlSrc = context.mediaUrl(props.src);
            if (htmlSrc && props.src.startsWith('mxc://') === false) {
              return (
                <a href={htmlSrc} target="_blank" rel="noreferrer noopener">
                  {props.alt || props.title || htmlSrc}
                </a>
              );
            }
            if (htmlSrc && 'data-mx-emoticon' in props) {
              return <CustomEmoji {...props} mxc={props.src} size={64} roomId={roomId} />;
            }
            if (htmlSrc) {
              const { src, alt, title, width, height } = props;
              const picture = { mxc: src, alt, title, width, height, roomId };
              return <InlinePicture key={src} {...picture} />;
            }
          }
        }

        if (domNode instanceof DOMText) {
          // An address in a link is a part of it, however far within.
          const inLink = around.link || isWithin(domNode, 'a');
          const linkify = !inLink && !isWithin(domNode, 'code');

          const jsx = (
            <NotificationText
              text={domNode.data}
              node={domNode}
              linkifyOpts={linkify ? params.linkifyOpts : undefined}
              highlightRegex={params.highlightRegex}
              render={inLink ? scaleLinkEmoji : scaleSystemEmoji}
            />
          );

          return jsx;
        }
        return undefined;
      },
    };
    return opts;
  };
  return optionsWithin({ link: false, ink: {} });
};
