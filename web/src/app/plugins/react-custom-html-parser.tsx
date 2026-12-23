/* eslint-disable jsx-a11y/alt-text */
import React, {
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
import sanitizeHtml from 'sanitize-html';
import classNames from 'classnames';
import { Box, Chip, config, Header, Icon, IconButton, Icons, Scroll, Text, toRem } from 'folds';
import { IntermediateRepresentation, Opts as LinkifyOpts, OptFn } from 'linkifyjs';
import { ErrorBoundary } from 'react-error-boundary';
import { ChildNode } from 'domhandler';
import { codeBlockAttribs, extractTextFromChildren, spoilerReason } from './htmlNodes';
import { CustomEmoji } from '../components/message/CustomEmoji';
import { InlinePicture } from '../components/message/InlinePicture';
import { NotificationText, useMentionHighlightSuppressed } from '../components/NotificationText';
import * as css from '../styles/CustomHtml.css';
import { getMxIdLocalPart } from '../utils/matrix';
import { trimReplyFromFormattedBody } from '../utils/room';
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
  handleMentionClick?: ReactEventHandler<HTMLElement>,
  content?: string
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
    children: content,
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

export const renderMention = (
  context: MessageRenderContext,
  currentRoomId: string | undefined,
  href: string,
  customProps: ComponentPropsWithoutRef<'a'>
) => {
  const userId = parseMatrixToUser(href);
  if (userId) {
    const label = context.renderMemberName
      ? context.renderMemberName(
          userId,
          context.memberName(userId) ?? getMxIdLocalPart(userId) ?? userId
        )
      : context.memberName(userId) ?? getMxIdLocalPart(userId);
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

  const matrixToRoom = parseMatrixToRoom(href);
  if (matrixToRoom) {
    const { roomIdOrAlias, viaServers } = matrixToRoom;
    const mentionRoom = context.room(roomIdOrAlias);

    const fallbackContent = mentionRoom ? `#${mentionRoom.name}` : roomIdOrAlias;

    return (
      <a
        href={href}
        {...customProps}
        className={css.Mention({
          highlight: currentRoomId === (mentionRoom?.roomId ?? roomIdOrAlias),
        })}
        data-mention-id={mentionRoom?.roomId ?? roomIdOrAlias}
        data-mention-via={viaServers?.join(',')}
      >
        {customProps.children ? customProps.children : fallbackContent}
      </a>
    );
  }

  const matrixToRoomEvent = parseMatrixToRoomEvent(href);
  if (matrixToRoomEvent) {
    const { roomIdOrAlias, eventId, threadRootId, viaServers } = matrixToRoomEvent;
    const mentionRoom = context.room(roomIdOrAlias);

    return (
      <a
        href={href}
        {...customProps}
        className={css.Mention({
          highlight: currentRoomId === (mentionRoom?.roomId ?? roomIdOrAlias),
        })}
        data-mention-id={mentionRoom?.roomId ?? roomIdOrAlias}
        data-mention-event-id={eventId}
        data-mention-thread-root-id={threadRootId}
        data-mention-via={viaServers?.join(',')}
      >
        {customProps.children
          ? customProps.children
          : `${threadRootId ? 'Thread message' : 'Message'}: ${
              mentionRoom ? `#${mentionRoom.name}` : roomIdOrAlias
            }`}
      </a>
    );
  }

  return undefined;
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

export const scaleSystemEmoji = (text: string): (string | React.JSX.Element)[] => {
  const parts: (string | React.JSX.Element)[] = [];
  let end = 0;
  Array.from(text.matchAll(ADDRESS_OR_EMOJI_REG_G)).forEach(({ 1: emoji, index = 0 }) => {
    if (!emoji) return;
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

// Render a reply preview from a formatted body, keeping spoiler contents
// censored. The plain `body` has no spoiler markup, so deriving the preview
// from it would leak spoilered text. We strip the formatted body down to plain
// text plus spoiler spans, then render those spans hidden and non-interactive.
export const scaleSystemEmojiWithSpoilers = (formattedBody: string): ReactNode => {
  const onlySpoilers = sanitizeHtml(
    // In one line: what stood on lines of its own is kept apart by a space.
    trimReplyFromFormattedBody(formattedBody).replace(
      /<(?:br|hr)\s*\/?>|<\/(?:p|div|li|h[1-6]|blockquote|pre|t[dhr]|summary)>/gi,
      ' '
    ),
    {
      allowedTags: ['span'],
      allowedAttributes: { span: ['data-mx-spoiler'] },
      disallowedTagsMode: 'discard',
    }
  );

  const opts: HTMLReactParserOptions = {
    replace: (domNode) => {
      if (domNode instanceof DOMText) {
        return <>{scaleSystemEmoji(domNode.data)}</>;
      }
      const reason = spoilerReason(domNode);
      if (reason !== undefined) {
        return (
          <span className={css.Spoiler({ active: true })} title={reason || undefined}>
            {domToReact((domNode as Element).children as DOMNode[], opts)}
          </span>
        );
      }
      return undefined;
    },
  };

  return parse(onlySpoilers, opts);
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

export function CodeBlock({ children, content }: { children: ChildNode[]; content: ReactNode }) {
  const attribs = codeBlockAttribs(children);
  const customLabel = attribs?.['data-label'];
  const language = languageOfClass(attribs?.class);
  const contentId = useId();

  const LINE_LIMIT = 14;
  const [largeCodeBlock, lines, title] = useMemo(() => {
    const code = extractTextFromChildren(children);
    const name = language ?? surelyIn(code);
    const count = countLines(code);
    return [
      count > LINE_LIMIT,
      // The end of the last line starts no other.
      code.endsWith('\n') ? count - 1 : count,
      name && (languageTitle(name) ?? name),
    ];
  }, [children, language]);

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
          <Text size="L400" truncate>
            {customLabel ?? title ?? 'Code'}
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

const isWithin = (node: DOMNode, name: string): boolean => {
  for (let up = node.parent; up; up = up.parent) {
    if ('name' in up && up.name === name) return true;
  }
  return false;
};

type HtmlParserParams = {
  linkifyOpts: LinkifyOpts;
  highlightRegex?: RegExp;
  handleSpoilerClick?: ReactEventHandler<HTMLElement>;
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
            <Text {...props} className={classNames(css.Paragraph, css.MarginSpaced)} size="Inherit">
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

        if (name === 'a' && testMatrixTo(tryDecodeURIComponent(props.href))) {
          const content = children.find((child) => !(child instanceof DOMText))
            ? undefined
            : children.map((c) => (c instanceof DOMText ? c.data : '')).join();

          const mention = renderMention(
            context,
            roomId,
            tryDecodeURIComponent(props.href),
            makeMentionCustomProps(params.handleMentionClick, content)
          );

          if (mention) return mention;
        }

        if (name === 'span' && 'data-mx-spoiler' in props) {
          return (
            <span
              {...props}
              role="button"
              tabIndex={params.handleSpoilerClick ? 0 : -1}
              onKeyDown={params.handleSpoilerClick}
              onClick={params.handleSpoilerClick}
              className={css.Spoiler()}
              aria-pressed
              style={{ cursor: 'pointer' }}
            >
              {domToReact(children, opts)}
            </span>
          );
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
        const linkify = !isWithin(domNode, 'a') && !isWithin(domNode, 'code');

        const jsx = (
          <NotificationText
            text={domNode.data}
            node={domNode}
            linkifyOpts={linkify ? params.linkifyOpts : undefined}
            highlightRegex={params.highlightRegex}
            render={scaleSystemEmoji}
          />
        );

        return jsx;
      }
      return undefined;
    },
  };
  return opts;
};
